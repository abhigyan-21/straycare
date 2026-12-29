'use strict';

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('assert');
const crypto = require('crypto');

const {
  createOtpService,
  OTP_PURPOSES,
  OTP_TTL_BY_PURPOSE,
  COOLDOWN_SECONDS,
  MAX_ATTEMPTS_PER_OTP,
  SEND_LIMIT_MAX,
  VERIFY_LIMIT_MAX,
} = require('../services/otp.service');

const TEST_SECRET = crypto.randomBytes(32).toString('hex');

/**
 * In-memory Redis mock that executes the exact Lua script contracts atomically
 * (single-threaded JS execution matches Redis single-threaded eval semantics).
 */
class MockRedis {
  constructor() {
    this.status = 'ready';
    this.hashes = new Map();
    this.strings = new Map();
    this.expiries = new Map(); // key -> epoch ms
    this.failWith = null;
  }

  _purgeExpired(key) {
    const exp = this.expiries.get(key);
    if (exp && Date.now() >= exp) {
      this.hashes.delete(key);
      this.strings.delete(key);
      this.expiries.delete(key);
    }
  }

  _ttl(key) {
    this._purgeExpired(key);
    if (!this.hashes.has(key) && !this.strings.has(key)) return -2;
    const exp = this.expiries.get(key);
    if (!exp) return -1;
    return Math.max(0, Math.ceil((exp - Date.now()) / 1000));
  }

  _checkHealth() {
    if (this.failWith) throw this.failWith;
    if (this.status !== 'ready') throw new Error('Connection is closed.');
  }

  expireKey(key, secondsFromNow = -1) {
    this.expiries.set(key, Date.now() + secondsFromNow * 1000);
  }

  async set(key, value, mode, ttl) {
    this._checkHealth();
    this.strings.set(key, String(value));
    if (mode === 'EX') {
      this.expiries.set(key, Date.now() + Number(ttl) * 1000);
    }
    return 'OK';
  }

  async eval(script, numKeys, ...args) {
    this._checkHealth();
    const keys = args.slice(0, numKeys);
    const argv = args.slice(numKeys);

    // Detect which Lua script is running by a unique marker
    if (script.includes("redis.call('HSET', KEYS[1]")) {
      // ISSUE_OTP_LUA
      const [otpKey, cdKey, rlKey] = keys;
      const [otpHash, nonce, maxAttempts, bindingHash, issuedAt, otpTtl, cdTtl, rlMax, rlWin] = argv;
      const cd = this._ttl(cdKey);
      if (cd > 0) return ['COOLDOWN', cd];

      this._purgeExpired(rlKey);
      const cur = Number(this.strings.get(rlKey) || '0');
      if (cur >= Number(rlMax)) {
        const t = this._ttl(rlKey);
        return ['RATE_LIMITED', t < 0 ? Number(rlWin) : t];
      }
      const next = cur + 1;
      this.strings.set(rlKey, String(next));
      if (next === 1) this.expiries.set(rlKey, Date.now() + Number(rlWin) * 1000);

      this.hashes.set(otpKey, {
        hash: otpHash,
        nonce,
        attempts: '0',
        maxAttempts,
        bindingHash,
        issuedAt,
      });
      this.expiries.set(otpKey, Date.now() + Number(otpTtl) * 1000);
      this.strings.set(cdKey, nonce);
      this.expiries.set(cdKey, Date.now() + Number(cdTtl) * 1000);
      return ['OK', nonce];
    }

    if (script.includes('deletedOtp')) {
      // ROLLBACK_OTP_LUA
      const [otpKey, cdKey] = keys;
      const [expectedNonce] = argv;
      this._purgeExpired(otpKey);
      this._purgeExpired(cdKey);
      let deletedOtp = 0;
      const h = this.hashes.get(otpKey);
      if (h && h.nonce === expectedNonce) {
        this.hashes.delete(otpKey);
        this.expiries.delete(otpKey);
        deletedOtp = 1;
      }
      if (this.strings.get(cdKey) === expectedNonce) {
        this.strings.delete(cdKey);
        this.expiries.delete(cdKey);
      }
      return deletedOtp;
    }

    if (script.includes('ctEqual')) {
      // VERIFY_OTP_LUA
      const [otpKey, verifyRlKey] = keys;
      const [expectedHash, expectedBinding, rlMax, rlWin] = argv;

      this._purgeExpired(verifyRlKey);
      const curV = Number(this.strings.get(verifyRlKey) || '0');
      if (curV >= Number(rlMax)) {
        const t = this._ttl(verifyRlKey);
        return ['VERIFY_RATE_LIMITED', t < 0 ? Number(rlWin) : t];
      }
      const nextV = curV + 1;
      this.strings.set(verifyRlKey, String(nextV));
      if (nextV === 1) this.expiries.set(verifyRlKey, Date.now() + Number(rlWin) * 1000);

      this._purgeExpired(otpKey);
      const h = this.hashes.get(otpKey);
      if (!h) return ['EXPIRED', 0];

      const maxAttempts = Number(h.maxAttempts || '5');
      let attempts = Number(h.attempts || '0');
      if (attempts >= maxAttempts) {
        this.hashes.delete(otpKey);
        this.expiries.delete(otpKey);
        return ['MAX_ATTEMPTS', 0];
      }

      const bindingOk = h.bindingHash === expectedBinding;
      const hashOk = h.hash === expectedHash;
      if (bindingOk && hashOk) {
        this.hashes.delete(otpKey);
        this.expiries.delete(otpKey);
        return ['OK', 0];
      }

      attempts += 1;
      h.attempts = String(attempts);
      if (attempts >= maxAttempts) {
        this.hashes.delete(otpKey);
        this.expiries.delete(otpKey);
        return ['MAX_ATTEMPTS', 0];
      }
      return ['INVALID', maxAttempts - attempts];
    }

    if (script.includes('BINDING_MISMATCH')) {
      // CONSUME_REG_TOKEN_LUA
      const [key] = keys;
      const [expectedEmailHash, expectedPurpose] = argv;
      this._purgeExpired(key);
      const raw = this.strings.get(key);
      if (!raw) return 'INVALID_OR_EXPIRED';
      const sep = raw.indexOf('|');
      if (sep < 0) return 'INVALID_OR_EXPIRED';
      const storedPurpose = raw.slice(0, sep);
      const storedEmailHash = raw.slice(sep + 1);
      if (storedPurpose !== expectedPurpose || storedEmailHash !== expectedEmailHash) {
        return 'BINDING_MISMATCH';
      }
      this.strings.delete(key);
      this.expiries.delete(key);
      return 'OK';
    }

    throw new Error('Unknown Lua script in MockRedis');
  }
}

let passed = 0;
let failed = 0;

async function test(name, fn) {
  try {
    await fn();
    passed++;
    console.log(`  PASS  ${name}`);
  } catch (err) {
    failed++;
    console.error(`  FAIL  ${name}: ${err.message}`);
  }
}

async function expectErrorCode(promise, expectedCode, expectedStatus) {
  try {
    await promise;
    assert.fail(`Expected error ${expectedCode} but resolved`);
  } catch (err) {
    assert.strictEqual(err.code, expectedCode, `Expected code ${expectedCode}, got ${err.code}: ${err.message}`);
    if (expectedStatus !== undefined) {
      assert.strictEqual(err.statusCode, expectedStatus, `Expected status ${expectedStatus}, got ${err.statusCode}`);
    }
  }
}

function makeRes() {
  const res = {
    statusCode: 200,
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
  return res;
}

async function runUnitTests() {
  console.log('\n=== OTP Service Unit Tests (Mocked Redis) ===');

  await test('Correct OTP verifies and cannot be reused', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u1:' });
    const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'user-1', binding: 'a@b.com' });
    assert.match(issued.otp, /^\d{6}$/);
    assert.strictEqual(issued.expiresInSeconds, OTP_TTL_BY_PURPOSE.email_verification);
    // Ensure zero plaintext OTP and zero raw email in Redis keys or values
    const allKeys = [...mock.hashes.keys(), ...mock.strings.keys()].join('|');
    const allVals = [...mock.hashes.values()].map(v => JSON.stringify(v)).join('|');
    assert.ok(!allKeys.includes('a@b.com'), 'Raw email leaked into Redis key');
    assert.ok(!allVals.includes(issued.otp), 'Plaintext OTP leaked into Redis value');

    const res = await svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'user-1', otp: issued.otp, binding: 'a@b.com' });
    assert.strictEqual(res.verified, true);
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'user-1', otp: issued.otp, binding: 'a@b.com' }),
      'OTP_EXPIRED',
      400
    );
  });

  await test('Rescuer upgrade OTP preserves 10-minute TTL', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u2:' });
    const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.RESCUER_UPGRADE, identifier: 'user-2', binding: 'u2@b.com' });
    assert.strictEqual(issued.expiresInSeconds, 600);
  });

  await test('Incorrect OTP decrements attempts and locks after 5 attempts', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u3:' });
    const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'u3@b.com', binding: 'password-reset' });
    const wrongOtp = issued.otp === '000000' ? '111111' : '000000';

    for (let i = 1; i < MAX_ATTEMPTS_PER_OTP; i++) {
      await expectErrorCode(
        svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'u3@b.com', otp: wrongOtp, binding: 'password-reset' }),
        'INVALID_OTP',
        400
      );
    }
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'u3@b.com', otp: wrongOtp, binding: 'password-reset' }),
      'MAX_ATTEMPTS',
      400
    );
    // Correct OTP no longer works after max attempts deleted it
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'u3@b.com', otp: issued.otp, binding: 'password-reset' }),
      'OTP_EXPIRED',
      400
    );
  });

  await test('Expired OTP is rejected', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u4:' });
    const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'u4', binding: 'u4@b.com' });
    for (const k of mock.hashes.keys()) mock.expireKey(k, -5);
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'u4', otp: issued.otp, binding: 'u4@b.com' }),
      'OTP_EXPIRED',
      400
    );
  });

  await test('Resend cooldown blocks reissue within 60s; concurrent issuance allows only 1', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u5:' });
    const results = await Promise.allSettled([
      svc.issueOtp({ purpose: OTP_PURPOSES.PARTNER_REGISTRATION, identifier: 'c@b.com', binding: 'partner-register' }),
      svc.issueOtp({ purpose: OTP_PURPOSES.PARTNER_REGISTRATION, identifier: 'c@b.com', binding: 'partner-register' }),
      svc.issueOtp({ purpose: OTP_PURPOSES.PARTNER_REGISTRATION, identifier: 'c@b.com', binding: 'partner-register' }),
    ]);
    const ok = results.filter(r => r.status === 'fulfilled');
    const rejected = results.filter(r => r.status === 'rejected');
    assert.strictEqual(ok.length, 1);
    assert.strictEqual(rejected.length, 2);
    assert.strictEqual(rejected[0].reason.code, 'COOLDOWN_ACTIVE');
    assert.strictEqual(rejected[0].reason.statusCode, 429);
    assert.ok(rejected[0].reason.meta.retryAfterSeconds <= COOLDOWN_SECONDS);
  });

  await test('Old OTP is invalidated after resend and cumulative send limit holds', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u6:' });
    const first = await svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'r@b.com', binding: 'password-reset' });
    // Expire cooldown only
    for (const k of mock.strings.keys()) {
      if (k.includes(':cd:')) mock.expireKey(k, -1);
    }
    const second = await svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'r@b.com', binding: 'password-reset' });
    if (first.otp !== second.otp) {
      await expectErrorCode(
        svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'r@b.com', otp: first.otp, binding: 'password-reset' }),
        'INVALID_OTP',
        400
      );
    }
    // Exhaust remaining send limit
    for (let i = 2; i < SEND_LIMIT_MAX; i++) {
      for (const k of mock.strings.keys()) {
        if (k.includes(':cd:')) mock.expireKey(k, -1);
      }
      await svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'r@b.com', binding: 'password-reset' });
    }
    for (const k of mock.strings.keys()) {
      if (k.includes(':cd:')) mock.expireKey(k, -1);
    }
    await expectErrorCode(
      svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'r@b.com', binding: 'password-reset' }),
      'RATE_LIMITED',
      429
    );
  });

  await test('Cumulative verification limit is NOT reset by resending OTP', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u7:' });
    let count = 0;
    while (count < VERIFY_LIMIT_MAX) {
      for (const k of mock.strings.keys()) {
        if (k.includes(':cd:')) mock.expireKey(k, -1);
      }
      // Reset send limit key just to test verify limit independently
      for (const k of mock.strings.keys()) {
        if (k.includes(':rl:send:')) mock.strings.delete(k);
      }
      const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'v@b.com', binding: 'password-reset' });
      const wrong = issued.otp === '000000' ? '111111' : '000000';
      for (let j = 0; j < 5 && count < VERIFY_LIMIT_MAX; j++) {
        await expectErrorCode(
          svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'v@b.com', otp: wrong, binding: 'password-reset' }),
          j === 4 ? 'MAX_ATTEMPTS' : 'INVALID_OTP',
          400
        );
        count++;
      }
    }
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'v@b.com', otp: '123456', binding: 'password-reset' }),
      'VERIFY_RATE_LIMITED',
      429
    );
  });

  await test('Concurrent verification allows exactly ONE consumer', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u8:' });
    const issued = await svc.issueOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'race-1', binding: 'race@b.com' });
    const results = await Promise.allSettled([
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'race-1', otp: issued.otp, binding: 'race@b.com' }),
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'race-1', otp: issued.otp, binding: 'race@b.com' }),
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'race-1', otp: issued.otp, binding: 'race@b.com' }),
    ]);
    assert.strictEqual(results.filter(r => r.status === 'fulfilled').length, 1);
    assert.strictEqual(results.filter(r => r.status === 'rejected').length, 2);
  });

  await test('Cross-purpose and cross-binding OTP attempts are rejected', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u9:' });
    const issued = await svc.issueOtp({
      purpose: OTP_PURPOSES.ADD_RESCUER,
      identifier: 'rescuer-42',
      binding: 'add-rescuer:partner-A:rescuer@b.com',
    });
    // Cross-purpose
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.PASSWORD_RESET, identifier: 'rescuer-42', otp: issued.otp, binding: 'password-reset' }),
      'OTP_EXPIRED',
      400
    );
    // Same purpose, different partner binding
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.ADD_RESCUER, identifier: 'rescuer-42', otp: issued.otp, binding: 'add-rescuer:partner-B:rescuer@b.com' }),
      'INVALID_OTP',
      400
    );
  });

  await test('Rollback deletes only matching nonce and never resets send rate limit', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u10:' });
    const first = await svc.issueOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'rb-1', binding: 'rb@b.com' });
    // Rollback with WRONG nonce must NOT delete newer OTP
    const wrongRb = await svc.rollbackOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'rb-1', nonce: 'wrong-nonce' });
    assert.strictEqual(wrongRb, false);
    // Rollback with RIGHT nonce deletes OTP & cooldown
    const okRb = await svc.rollbackOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'rb-1', nonce: first.nonce });
    assert.strictEqual(okRb, true);
    // Send rate limit count must still be 1 (not reset)
    const rlEntry = [...mock.strings.entries()].find(([k]) => k.includes(':rl:send:'));
    assert.strictEqual(rlEntry[1], '1');
    // Definitive vs ambiguous classification
    assert.strictEqual(svc.isDefinitiveEmailFailure({ success: false, error: 'Invalid recipient address' }), true);
    assert.strictEqual(svc.isDefinitiveEmailFailure({ success: false, error: 'Request ETIMEDOUT after 8000ms' }), false);
    assert.strictEqual(svc.isDefinitiveEmailFailure({ success: false, error: 'socket hang up' }), false);
  });

  await test('Partner registration token binds email/purpose and is single-use', async () => {
    const mock = new MockRedis();
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u11:' });
    const { registerToken } = await svc.issuePartnerRegistrationToken('Partner@Example.com');
    // Mismatched email does NOT consume token
    await expectErrorCode(
      svc.consumePartnerRegistrationToken('other@example.com', registerToken),
      'REGISTER_TOKEN_MISMATCH',
      400
    );
    // Correct email consumes atomically
    const r = await svc.consumePartnerRegistrationToken('partner@example.com', registerToken);
    assert.strictEqual(r.consumed, true);
    // Replay fails
    await expectErrorCode(
      svc.consumePartnerRegistrationToken('partner@example.com', registerToken),
      'INVALID_REGISTER_TOKEN',
      400
    );
  });

  await test('Redis unavailability fails safely with 503', async () => {
    const mock = new MockRedis();
    mock.status = 'close';
    const svc = createOtpService({ redisClient: mock, getSecret: () => TEST_SECRET, keyPrefix: 'u12:' });
    await expectErrorCode(
      svc.issueOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'down-1', binding: 'd@b.com' }),
      'REDIS_UNAVAILABLE',
      503
    );
    await expectErrorCode(
      svc.verifyOtp({ purpose: OTP_PURPOSES.EMAIL_VERIFICATION, identifier: 'down-1', otp: '123456', binding: 'd@b.com' }),
      'REDIS_UNAVAILABLE',
      503
    );
  });
}

async function runControllerTests() {
  console.log('\n=== Controller Integration Tests (Mocked Prisma, Email, Redis) ===');

  const path = require('path');
  const mockRedis = new MockRedis();
  const mockOtpService = createOtpService({
    redisClient: mockRedis,
    getSecret: () => TEST_SECRET,
    keyPrefix: 'ctrl:',
  });

  let lastEmailOtp = null;
  let emailResponse = { success: true, messageId: 'msg-1', provider: 'brevo' };
  const usersDb = new Map();
  let forceNextUpdateFail = false;

  const mockPrisma = {
    user: {
      findUnique: async ({ where }) => {
        if (where.id) return usersDb.get(where.id) || null;
        if (where.email) return [...usersDb.values()].find(u => u.email === where.email) || null;
        if (where.phone) return [...usersDb.values()].find(u => u.phone === where.phone) || null;
        return null;
      },
      create: async ({ data }) => {
        const u = { id: `id-${usersDb.size + 1}`, role: 'USER', isEmailVerified: false, status: 'Active', ...data };
        usersDb.set(u.id, u);
        return u;
      },
      update: async ({ where, data }) => {
        if (forceNextUpdateFail) {
          forceNextUpdateFail = false;
          throw new Error('Simulated PostgreSQL write failure');
        }
        const u = where.id ? usersDb.get(where.id) : [...usersDb.values()].find(x => x.email === where.email);
        if (!u) throw new Error('Not found');
        Object.assign(u, data);
        return u;
      },
      delete: async ({ where }) => {
        usersDb.delete(where.id);
      },
    },
    partner: {
      create: async ({ data }) => ({ id: 'partner-new', ...data }),
    },
    petDocument: {
      create: async ({ data }) => ({ id: 'doc-1', ...data }),
    },
  };

  const mockEmailService = {
    sendEmail: async ({ html }) => {
      const m = html.match(/>\s*(\d{6})\s*</);
      if (m) lastEmailOtp = m[1];
      return emailResponse;
    },
  };

  // Inject mocks into require.cache before loading controllers
  const otpPath = path.resolve(__dirname, '../services/otp.service.js');
  const prismaPath = path.resolve(__dirname, '../db/prisma.js');
  const emailPath = path.resolve(__dirname, '../services/email.service.js');
  const authMwPath = path.resolve(__dirname, '../features/auth/auth.middleware.js');
  const savedOtp = require.cache[otpPath];
  const savedPrisma = require.cache[prismaPath];
  const savedEmail = require.cache[emailPath];
  const savedMw = require.cache[authMwPath];

  require.cache[otpPath] = { id: otpPath, filename: otpPath, loaded: true, exports: { ...mockOtpService, OTP_PURPOSES, OtpServiceError: require('../services/otp.service').OtpServiceError } };
  require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: mockEmailService };
  require.cache[authMwPath] = { id: authMwPath, filename: authMwPath, loaded: true, exports: { generateToken: () => 'mock-jwt' } };

  const authCtrlPath = path.resolve(__dirname, '../features/auth/auth.controller.js');
  const userCtrlPath = path.resolve(__dirname, '../features/users/user.controller.js');
  delete require.cache[authCtrlPath];
  delete require.cache[userCtrlPath];

  const authCtrl = require(authCtrlPath);
  const userCtrl = require(userCtrlPath);

  await test('Flow 1: register + verifyEmail via Redis', async () => {
    const res = makeRes();
    await authCtrl.register({
      body: { name: 'Alice', email: 'alice@test.com', phone: '9999999991', password: 'Password@1' },
    }, res);
    assert.strictEqual(res.statusCode, 201);
    const alice = [...usersDb.values()].find(u => u.email === 'alice@test.com');
    assert.strictEqual(alice.emailOtp, undefined);
    // Allow background email promise to resolve
    await new Promise(r => setTimeout(r, 20));
    const vRes = makeRes();
    await authCtrl.verifyEmail({ user: { id: alice.id }, body: { otp: lastEmailOtp } }, vRes);
    assert.strictEqual(vRes.statusCode, 200);
    assert.strictEqual(alice.isEmailVerified, true);
  });

  await test('Flow 2: forgotPassword prevents account enumeration + resetPassword works', async () => {
    const rMissing = makeRes();
    await authCtrl.forgotPassword({ body: { email: 'nobody@test.com' } }, rMissing);
    const rExists = makeRes();
    await authCtrl.forgotPassword({ body: { email: 'alice@test.com' } }, rExists);
    assert.strictEqual(rMissing.statusCode, 200);
    assert.strictEqual(rExists.statusCode, 200);
    assert.strictEqual(rMissing.body.message, rExists.body.message);

    const rReset = makeRes();
    await authCtrl.resetPassword({ body: { email: 'alice@test.com', otp: lastEmailOtp, newPassword: 'NewPassword@2' } }, rReset);
    assert.strictEqual(rReset.statusCode, 200);
  });

  await test('Flow 3: Partner pre-registration returns opaque token (no OTP/JWT) and prevents replay', async () => {
    const sRes = makeRes();
    await authCtrl.sendRegistrationOtp({ body: { email: 'partner@test.com' } }, sRes);
    assert.strictEqual(sRes.statusCode, 200);
    assert.ok(sRes.body.verificationToken);
    assert.ok(!sRes.body.verificationToken.includes('.'), 'verificationToken must not be a JWT');
    assert.ok(!sRes.body.verificationToken.includes(lastEmailOtp), 'verificationToken must not contain OTP');

    const vRes = makeRes();
    await authCtrl.verifyRegistrationOtp({ body: { email: 'partner@test.com', otp: lastEmailOtp } }, vRes);
    assert.strictEqual(vRes.statusCode, 200);
    assert.ok(vRes.body.registerToken);

    const partnerBody = {
      organizationName: 'Test NGO',
      organizationType: 'ngo',
      email: 'partner@test.com',
      phone: '8888888888',
      registrationNumber: 'REG123',
      address: '123 St',
      password: 'Password@1',
      upiId: 'test@upi',
      upiQrCode: 'qr-data',
      registerToken: vRes.body.registerToken,
    };
    const reg1 = makeRes();
    await authCtrl.registerPartner({ body: partnerBody }, reg1);
    assert.strictEqual(reg1.statusCode, 201);

    // Replay with different phone so email uniqueness isn't what blocks it — token must fail!
    const reg2 = makeRes();
    await authCtrl.registerPartner({ body: { ...partnerBody, email: 'partner2@test.com', phone: '7777777777' } }, reg2);
    assert.strictEqual(reg2.statusCode, 400);
  });

  await test('Flow 4: addRescuer binds OTP to exact clinic + target user', async () => {
    usersDb.set('vet-a', { id: 'vet-a', role: 'VET', partnerId: 'clinic-A', partner: { name: 'Clinic A' } });
    usersDb.set('vet-b', { id: 'vet-b', role: 'VET', partnerId: 'clinic-B', partner: { name: 'Clinic B' } });
    usersDb.set('bob', { id: 'bob', name: 'Bob', email: 'bob@test.com', role: 'USER', partnerId: null });

    const reqRes = makeRes();
    await userCtrl.requestAddRescuerOtp({ user: { id: 'vet-a' }, body: { email: 'bob@test.com' } }, reqRes);
    assert.strictEqual(reqRes.statusCode, 200);

    // Clinic B tries to hijack Clinic A's OTP for Bob
    const hijackRes = makeRes();
    await userCtrl.addRescuer({ user: { id: 'vet-b' }, body: { email: 'bob@test.com', otp: lastEmailOtp } }, hijackRes);
    assert.strictEqual(hijackRes.statusCode, 400);

    // Clinic A succeeds
    const okRes = makeRes();
    await userCtrl.addRescuer({ user: { id: 'vet-a' }, body: { email: 'bob@test.com', otp: lastEmailOtp } }, okRes);
    assert.strictEqual(okRes.statusCode, 200);
    assert.strictEqual(usersDb.get('bob').partnerId, 'clinic-A');
  });

  await test('Flow 5: rescuerUpgrade + PostgreSQL failure does NOT restore consumed OTP', async () => {
    usersDb.set('carol', { id: 'carol', name: 'Carol', email: 'carol@test.com', role: 'USER' });
    const reqRes = makeRes();
    await userCtrl.requestRescuerUpgradeOtp({ user: { id: 'carol' } }, reqRes);
    assert.strictEqual(reqRes.statusCode, 200);

    forceNextUpdateFail = true;
    const failRes = makeRes();
    await userCtrl.verifyRescuerUpgradeOtp({ user: { id: 'carol' }, body: { otp: lastEmailOtp } }, failRes);
    assert.strictEqual(failRes.statusCode, 500);

    // Consumed OTP must NOT be usable again even after DB failure
    const retryRes = makeRes();
    await userCtrl.verifyRescuerUpgradeOtp({ user: { id: 'carol' }, body: { otp: lastEmailOtp } }, retryRes);
    assert.strictEqual(retryRes.statusCode, 400);
  });

  await test('Definitive email delivery failure rolls back OTP & returns 502', async () => {
    emailResponse = { success: false, error: 'Invalid recipient address' };
    const r = makeRes();
    await authCtrl.sendRegistrationOtp({ body: { email: 'bounce@test.com' } }, r);
    assert.strictEqual(r.statusCode, 502);
    // Cooldown was released so immediate retry succeeds once email recovers
    emailResponse = { success: true, messageId: 'msg-2', provider: 'brevo' };
    const r2 = makeRes();
    await authCtrl.sendRegistrationOtp({ body: { email: 'bounce@test.com' } }, r2);
    assert.strictEqual(r2.statusCode, 200);
  });

  // Restore require.cache
  if (savedOtp) require.cache[otpPath] = savedOtp; else delete require.cache[otpPath];
  if (savedPrisma) require.cache[prismaPath] = savedPrisma; else delete require.cache[prismaPath];
  if (savedEmail) require.cache[emailPath] = savedEmail; else delete require.cache[emailPath];
  if (savedMw) require.cache[authMwPath] = savedMw; else delete require.cache[authMwPath];
}

async function runLiveRedisTest() {
  console.log('\n=== Controlled Live Upstash Redis Integration Test ===');
  const { redis, closeRedis } = require('../db/redis');
  if (!redis) {
    console.log('  SKIP  REDIS_URL not configured.');
    return;
  }

  const runPrefix = `furzo:test:${crypto.randomBytes(6).toString('hex')}:`;
  const createdPatterns = `${runPrefix}*`;

  try {
    await new Promise((resolve, reject) => {
      if (redis.status === 'ready') return resolve();
      const t = setTimeout(() => reject(new Error('Redis ready timeout')), 7000);
      redis.once('ready', () => { clearTimeout(t); resolve(); });
      redis.once('error', (e) => { clearTimeout(t); reject(e); });
    });

    const liveSvc = createOtpService({
      redisClient: redis,
      getSecret: () => process.env.OTP_SECRET,
      keyPrefix: runPrefix,
    });

    await test('Live Redis: PING & atomic issue/verify/cooldown/single-use', async () => {
      const pong = await redis.ping();
      assert.strictEqual(pong, 'PONG');
      const issued = await liveSvc.issueOtp({
        purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
        identifier: 'integration-check@example.invalid',
        binding: 'partner-register',
      });
      await expectErrorCode(
        liveSvc.issueOtp({
          purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
          identifier: 'integration-check@example.invalid',
          binding: 'partner-register',
        }),
        'COOLDOWN_ACTIVE',
        429
      );
      const verified = await liveSvc.verifyOtp({
        purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
        identifier: 'integration-check@example.invalid',
        otp: issued.otp,
        binding: 'partner-register',
      });
      assert.strictEqual(verified.verified, true);
      await expectErrorCode(
        liveSvc.verifyOtp({
          purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
          identifier: 'integration-check@example.invalid',
          otp: issued.otp,
          binding: 'partner-register',
        }),
        'OTP_EXPIRED',
        400
      );
    });

    await test('Live Redis: partner registration token atomic consume & replay block', async () => {
      const { registerToken } = await liveSvc.issuePartnerRegistrationToken('integration-check@example.invalid');
      const ok = await liveSvc.consumePartnerRegistrationToken('integration-check@example.invalid', registerToken);
      assert.strictEqual(ok.consumed, true);
      await expectErrorCode(
        liveSvc.consumePartnerRegistrationToken('integration-check@example.invalid', registerToken),
        'INVALID_REGISTER_TOKEN',
        400
      );
    });
  } finally {
    // Clean up ONLY keys in our isolated test prefix (never FLUSHDB/FLUSHALL)
    try {
      let cursor = '0';
      do {
        const [nextCursor, keys] = await redis.scan(cursor, 'MATCH', createdPatterns, 'COUNT', 100);
        cursor = nextCursor;
        if (keys.length > 0) await redis.del(...keys);
      } while (cursor !== '0');
    } catch (cleanErr) {
      console.warn('Warning cleaning up test keys:', cleanErr.message);
    }
    await closeRedis();
  }
}

(async () => {
  await runUnitTests();
  await runControllerTests();
  if (process.argv.includes('--live')) {
    await runLiveRedisTest();
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
