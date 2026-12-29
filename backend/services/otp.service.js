'use strict';

const crypto = require('crypto');
const { redis: defaultRedis } = require('../db/redis');

const OTP_PURPOSES = Object.freeze({
  EMAIL_VERIFICATION: 'email_verification',
  PASSWORD_RESET: 'password_reset',
  PARTNER_REGISTRATION: 'partner_registration',
  ADD_RESCUER: 'add_rescuer',
  RESCUER_UPGRADE: 'rescuer_upgrade',
});

const OTP_TTL_BY_PURPOSE = Object.freeze({
  [OTP_PURPOSES.EMAIL_VERIFICATION]: 5 * 60,     // 5 minutes
  [OTP_PURPOSES.PASSWORD_RESET]: 5 * 60,         // 5 minutes
  [OTP_PURPOSES.PARTNER_REGISTRATION]: 5 * 60,   // 5 minutes
  [OTP_PURPOSES.ADD_RESCUER]: 5 * 60,            // 5 minutes
  [OTP_PURPOSES.RESCUER_UPGRADE]: 10 * 60,       // 10 minutes
});

const COOLDOWN_SECONDS = 60;
const MAX_ATTEMPTS_PER_OTP = 5;
const SEND_LIMIT_MAX = 5;
const SEND_LIMIT_WINDOW_SECONDS = 15 * 60;       // 15 minutes cumulative
const VERIFY_LIMIT_MAX = 15;
const VERIFY_LIMIT_WINDOW_SECONDS = 15 * 60;     // 15 minutes cumulative across resends
const PARTNER_REG_TOKEN_TTL_SECONDS = 10 * 60;   // 10 minutes

class OtpServiceError extends Error {
  constructor(code, message, statusCode = 400, meta = {}) {
    super(message);
    this.name = 'OtpServiceError';
    this.code = code;
    this.statusCode = statusCode;
    this.meta = meta;
  }
}

/**
 * Atomic OTP issuance Lua script.
 * KEYS[1]: otpKey
 * KEYS[2]: cooldownKey
 * KEYS[3]: sendLimitKey
 * ARGV[1]: otpHash
 * ARGV[2]: nonce
 * ARGV[3]: maxAttempts
 * ARGV[4]: bindingHash
 * ARGV[5]: issuedAt (ISO or epoch ms)
 * ARGV[6]: otpTtlSeconds
 * ARGV[7]: cooldownTtlSeconds
 * ARGV[8]: sendLimitMax
 * ARGV[9]: sendLimitWindowSeconds
 */
const ISSUE_OTP_LUA = `
local cdTtl = redis.call('TTL', KEYS[2])
if cdTtl > 0 then
  return { 'COOLDOWN', cdTtl }
end

local currentSends = tonumber(redis.call('GET', KEYS[3]) or '0')
local maxSends = tonumber(ARGV[8])
if currentSends >= maxSends then
  local rlTtl = redis.call('TTL', KEYS[3])
  if rlTtl < 0 then rlTtl = tonumber(ARGV[9]) end
  return { 'RATE_LIMITED', rlTtl }
end

local newCount = redis.call('INCR', KEYS[3])
if newCount == 1 then
  redis.call('EXPIRE', KEYS[3], tonumber(ARGV[9]))
end

redis.call('HSET', KEYS[1],
  'hash', ARGV[1],
  'nonce', ARGV[2],
  'attempts', '0',
  'maxAttempts', ARGV[3],
  'bindingHash', ARGV[4],
  'issuedAt', ARGV[5]
)
redis.call('EXPIRE', KEYS[1], tonumber(ARGV[6]))
redis.call('SET', KEYS[2], ARGV[2], 'EX', tonumber(ARGV[7]))

return { 'OK', ARGV[2] }
`;

/**
 * Safe OTP rollback Lua script (for definitive email delivery failures).
 * Deletes otpKey / cooldownKey ONLY if their nonce matches the failed issuance.
 * Never resets cumulative send/verify rate limits.
 * KEYS[1]: otpKey
 * KEYS[2]: cooldownKey
 * ARGV[1]: expectedNonce
 */
const ROLLBACK_OTP_LUA = `
local deletedOtp = 0
local storedNonce = redis.call('HGET', KEYS[1], 'nonce')
if storedNonce == ARGV[1] then
  redis.call('DEL', KEYS[1])
  deletedOtp = 1
end

local cdNonce = redis.call('GET', KEYS[2])
if cdNonce == ARGV[1] then
  redis.call('DEL', KEYS[2])
end

return deletedOtp
`;

/**
 * Atomic OTP verification & single-use consumption Lua script.
 * KEYS[1]: otpKey
 * KEYS[2]: verifyLimitKey
 * ARGV[1]: expectedOtpHash
 * ARGV[2]: expectedBindingHash
 * ARGV[3]: verifyLimitMax
 * ARGV[4]: verifyLimitWindowSeconds
 */
const VERIFY_OTP_LUA = `
local currentVerifies = tonumber(redis.call('GET', KEYS[2]) or '0')
local maxVerifies = tonumber(ARGV[3])
if currentVerifies >= maxVerifies then
  local rlTtl = redis.call('TTL', KEYS[2])
  if rlTtl < 0 then rlTtl = tonumber(ARGV[4]) end
  return { 'VERIFY_RATE_LIMITED', rlTtl }
end

local newVerifyCount = redis.call('INCR', KEYS[2])
if newVerifyCount == 1 then
  redis.call('EXPIRE', KEYS[2], tonumber(ARGV[4]))
end

if redis.call('EXISTS', KEYS[1]) == 0 then
  return { 'EXPIRED', 0 }
end

local storedHash = redis.call('HGET', KEYS[1], 'hash')
local storedBinding = redis.call('HGET', KEYS[1], 'bindingHash')
local attempts = tonumber(redis.call('HGET', KEYS[1], 'attempts') or '0')
local maxAttempts = tonumber(redis.call('HGET', KEYS[1], 'maxAttempts') or '5')

if attempts >= maxAttempts then
  redis.call('DEL', KEYS[1])
  return { 'MAX_ATTEMPTS', 0 }
end

local function ctEqual(a, b)
  if not a or not b or #a ~= #b then
    return false
  end
  local diff = 0
  for i = 1, #a do
    diff = diff + math.abs(string.byte(a, i) - string.byte(b, i))
  end
  return diff == 0
end

local bindingOk = ctEqual(storedBinding, ARGV[2])
local hashOk = ctEqual(storedHash, ARGV[1])

if bindingOk and hashOk then
  redis.call('DEL', KEYS[1])
  return { 'OK', 0 }
end

attempts = redis.call('HINCRBY', KEYS[1], 'attempts', 1)
if attempts >= maxAttempts then
  redis.call('DEL', KEYS[1])
  return { 'MAX_ATTEMPTS', 0 }
end

return { 'INVALID', maxAttempts - attempts }
`;

/**
 * Atomic single-use partner registration authorization token consumption.
 * Validates emailHash and purpose binding BEFORE deleting.
 * KEYS[1]: regAuthKey
 * ARGV[1]: expectedEmailHash
 * ARGV[2]: expectedPurpose
 */
const CONSUME_REG_TOKEN_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return 'INVALID_OR_EXPIRED'
end

local sep = string.find(raw, '|', 1, true)
if not sep then
  return 'INVALID_OR_EXPIRED'
end

local storedPurpose = string.sub(raw, 1, sep - 1)
local storedEmailHash = string.sub(raw, sep + 1)

if storedPurpose ~= ARGV[2] or storedEmailHash ~= ARGV[1] then
  return 'BINDING_MISMATCH'
end

redis.call('DEL', KEYS[1])
return 'OK'
`;

function createOtpService({
  redisClient = defaultRedis,
  getSecret = () => process.env.OTP_SECRET,
  keyPrefix = process.env.OTP_KEY_PREFIX || '',
} = {}) {
  function requireSecret() {
    const secret = getSecret();
    if (!secret || typeof secret !== 'string' || secret.trim().length < 16) {
      throw new OtpServiceError(
        'OTP_CONFIG_ERROR',
        'OTP service is temporarily unavailable due to server configuration.',
        503
      );
    }
    return secret;
  }

  function requireRedis() {
    if (!redisClient || (redisClient.status && redisClient.status !== 'ready')) {
      throw new OtpServiceError(
        'REDIS_UNAVAILABLE',
        'Verification service is temporarily unavailable. Please try again shortly.',
        503
      );
    }
    return redisClient;
  }

  function normalizeIdentifier(identifier) {
    if (identifier === undefined || identifier === null) {
      throw new OtpServiceError('INVALID_INPUT', 'Identifier is required.', 400);
    }
    const normalized = String(identifier).trim().toLowerCase();
    if (!normalized) {
      throw new OtpServiceError('INVALID_INPUT', 'Identifier is required.', 400);
    }
    return normalized;
  }

  function normalizePurpose(purpose) {
    if (!purpose || !OTP_TTL_BY_PURPOSE[purpose]) {
      throw new OtpServiceError('INVALID_PURPOSE', 'Invalid verification purpose.', 400);
    }
    return purpose;
  }

  function hmacHex(value, secret) {
    return crypto.createHmac('sha256', secret).update(value).digest('hex');
  }

  function buildKeys(purpose, identifier, secret) {
    const normalizedId = normalizeIdentifier(identifier);
    const idHash = hmacHex(`id:${purpose}:${normalizedId}`, secret).slice(0, 32);
    return {
      normalizedId,
      idHash,
      otpKey: `${keyPrefix}otp:${purpose}:${idHash}`,
      cooldownKey: `${keyPrefix}otp:cd:${purpose}:${idHash}`,
      sendLimitKey: `${keyPrefix}otp:rl:send:${purpose}:${idHash}`,
      verifyLimitKey: `${keyPrefix}otp:rl:verify:${purpose}:${idHash}`,
    };
  }

  function buildBindingHash(purpose, binding, secret) {
    const normalizedBinding = binding ? String(binding).trim().toLowerCase() : 'default';
    return hmacHex(`bind:${purpose}:${normalizedBinding}`, secret);
  }

  function buildOtpHash(purpose, normalizedId, otp, secret) {
    return hmacHex(`otp:${purpose}:${normalizedId}:${String(otp).trim()}`, secret);
  }

  function generateSixDigitOtp() {
    return crypto.randomInt(100000, 1000000).toString();
  }

  function wrapRedisError(err) {
    if (err instanceof OtpServiceError) return err;
    console.error(`[OtpService] Redis operation failed: ${err.code || err.name || 'UNKNOWN'}`);
    return new OtpServiceError(
      'REDIS_UNAVAILABLE',
      'Verification service is temporarily unavailable. Please try again shortly.',
      503
    );
  }

  /**
   * Atomically issue a new OTP, enforcing resend cooldown and cumulative send limits,
   * and invalidating any previously issued OTP for the same purpose + identity.
   */
  async function issueOtp({ purpose, identifier, binding = '' }) {
    const validPurpose = normalizePurpose(purpose);
    const secret = requireSecret();
    const client = requireRedis();

    const { normalizedId, otpKey, cooldownKey, sendLimitKey } = buildKeys(validPurpose, identifier, secret);
    const otp = generateSixDigitOtp();
    const nonce = crypto.randomBytes(16).toString('hex');
    const otpHash = buildOtpHash(validPurpose, normalizedId, otp, secret);
    const bindingHash = buildBindingHash(validPurpose, binding, secret);
    const ttlSeconds = OTP_TTL_BY_PURPOSE[validPurpose];

    let result;
    try {
      result = await client.eval(
        ISSUE_OTP_LUA,
        3,
        otpKey,
        cooldownKey,
        sendLimitKey,
        otpHash,
        nonce,
        String(MAX_ATTEMPTS_PER_OTP),
        bindingHash,
        String(Date.now()),
        String(ttlSeconds),
        String(COOLDOWN_SECONDS),
        String(SEND_LIMIT_MAX),
        String(SEND_LIMIT_WINDOW_SECONDS)
      );
    } catch (err) {
      throw wrapRedisError(err);
    }

    const [status, value] = result || [];
    if (status === 'COOLDOWN') {
      throw new OtpServiceError(
        'COOLDOWN_ACTIVE',
        `Please wait ${value} seconds before requesting a new OTP.`,
        429,
        { retryAfterSeconds: Number(value) }
      );
    }
    if (status === 'RATE_LIMITED') {
      throw new OtpServiceError(
        'RATE_LIMITED',
        'Too many OTP requests for this account. Please try again later.',
        429,
        { retryAfterSeconds: Number(value) }
      );
    }
    if (status !== 'OK') {
      throw new OtpServiceError(
        'REDIS_UNAVAILABLE',
        'Verification service is temporarily unavailable. Please try again shortly.',
        503
      );
    }

    return {
      otp,
      nonce,
      expiresInSeconds: ttlSeconds,
      cooldownSeconds: COOLDOWN_SECONDS,
    };
  }

  /**
   * Safely roll back an OTP only when email delivery definitively fails.
   * Only removes the OTP/cooldown matching `nonce`; never touches cumulative rate limits.
   */
  async function rollbackOtp({ purpose, identifier, nonce }) {
    if (!nonce) return false;
    try {
      const validPurpose = normalizePurpose(purpose);
      const secret = requireSecret();
      const client = requireRedis();
      const { otpKey, cooldownKey } = buildKeys(validPurpose, identifier, secret);
      const deleted = await client.eval(ROLLBACK_OTP_LUA, 2, otpKey, cooldownKey, nonce);
      return Number(deleted) === 1;
    } catch (err) {
      console.warn(`[OtpService] Failed to roll back OTP after delivery failure: ${err.code || err.name || 'UNKNOWN'}`);
      return false;
    }
  }

  /**
   * Atomically verify and consume an OTP.
   * Enforces cumulative identity verification limits (across resends),
   * per-OTP attempt limits, purpose binding, operation binding, and single-use consumption.
   */
  async function verifyOtp({ purpose, identifier, otp, binding = '' }) {
    const validPurpose = normalizePurpose(purpose);
    if (!otp || !/^\d{6}$/.test(String(otp).trim())) {
      throw new OtpServiceError('INVALID_OTP', 'Invalid or expired OTP code.', 400);
    }

    const secret = requireSecret();
    const client = requireRedis();

    const { normalizedId, otpKey, verifyLimitKey } = buildKeys(validPurpose, identifier, secret);
    const expectedOtpHash = buildOtpHash(validPurpose, normalizedId, otp, secret);
    const expectedBindingHash = buildBindingHash(validPurpose, binding, secret);

    let result;
    try {
      result = await client.eval(
        VERIFY_OTP_LUA,
        2,
        otpKey,
        verifyLimitKey,
        expectedOtpHash,
        expectedBindingHash,
        String(VERIFY_LIMIT_MAX),
        String(VERIFY_LIMIT_WINDOW_SECONDS)
      );
    } catch (err) {
      throw wrapRedisError(err);
    }

    const [status, remaining] = result || [];
    switch (status) {
      case 'OK':
        return { verified: true };
      case 'VERIFY_RATE_LIMITED':
        throw new OtpServiceError(
          'VERIFY_RATE_LIMITED',
          'Too many verification attempts. Please try again later.',
          429,
          { retryAfterSeconds: Number(remaining) }
        );
      case 'MAX_ATTEMPTS':
        throw new OtpServiceError(
          'MAX_ATTEMPTS',
          'Maximum verification attempts exceeded. Please request a new OTP.',
          400
        );
      case 'EXPIRED':
        throw new OtpServiceError(
          'OTP_EXPIRED',
          'Invalid or expired OTP code.',
          400
        );
      case 'INVALID':
        throw new OtpServiceError(
          'INVALID_OTP',
          'Invalid or expired OTP code.',
          400,
          { remainingAttempts: Number(remaining) }
        );
      default:
        throw new OtpServiceError(
          'REDIS_UNAVAILABLE',
          'Verification service is temporarily unavailable. Please try again shortly.',
          503
        );
    }
  }

  /**
   * Issue a short-lived, single-use authorization token after partner email OTP verification.
   * Contains NO OTP; only its HMAC hash is stored in Redis bound to email & purpose.
   */
  async function issuePartnerRegistrationToken(email) {
    const secret = requireSecret();
    const client = requireRedis();
    const normalizedEmail = normalizeIdentifier(email);
    const token = crypto.randomBytes(32).toString('hex');
    const tokenHash = hmacHex(`regtok:${token}`, secret);
    const emailHash = hmacHex(`email:${normalizedEmail}`, secret);
    const key = `${keyPrefix}reg:auth:${tokenHash}`;

    try {
      await client.set(
        key,
        `${OTP_PURPOSES.PARTNER_REGISTRATION}|${emailHash}`,
        'EX',
        PARTNER_REG_TOKEN_TTL_SECONDS
      );
    } catch (err) {
      throw wrapRedisError(err);
    }

    return {
      registerToken: token,
      expiresInSeconds: PARTNER_REG_TOKEN_TTL_SECONDS,
    };
  }

  /**
   * Validate email + purpose binding and atomically consume the partner registration token.
   */
  async function consumePartnerRegistrationToken(email, token) {
    if (!token || typeof token !== 'string' || !token.trim()) {
      throw new OtpServiceError(
        'INVALID_REGISTER_TOKEN',
        'Email verification is required before registration.',
        400
      );
    }

    const secret = requireSecret();
    const client = requireRedis();
    const normalizedEmail = normalizeIdentifier(email);
    const tokenHash = hmacHex(`regtok:${token.trim()}`, secret);
    const emailHash = hmacHex(`email:${normalizedEmail}`, secret);
    const key = `${keyPrefix}reg:auth:${tokenHash}`;

    let status;
    try {
      status = await client.eval(
        CONSUME_REG_TOKEN_LUA,
        1,
        key,
        emailHash,
        OTP_PURPOSES.PARTNER_REGISTRATION
      );
    } catch (err) {
      throw wrapRedisError(err);
    }

    if (status === 'BINDING_MISMATCH') {
      throw new OtpServiceError(
        'REGISTER_TOKEN_MISMATCH',
        'Email verification does not match registration email.',
        400
      );
    }
    if (status !== 'OK') {
      throw new OtpServiceError(
        'INVALID_REGISTER_TOKEN',
        'Email verification expired or already used. Please verify your email again.',
        400
      );
    }

    return { consumed: true };
  }

  /**
   * Distinguishes definitive email delivery failures from ambiguous timeouts/network drops.
   */
  function isDefinitiveEmailFailure(result) {
    if (!result || result.success) return false;
    const msg = String(result.error || '').toLowerCase();
    const ambiguousPatterns = [
      'etimedout',
      'timeout',
      'timed out',
      'econnaborted',
      'econnreset',
      'socket hang up',
      'aborterror',
      'aborted',
      'network error',
    ];
    return !ambiguousPatterns.some((pattern) => msg.includes(pattern));
  }

  return {
    issueOtp,
    rollbackOtp,
    verifyOtp,
    issuePartnerRegistrationToken,
    consumePartnerRegistrationToken,
    isDefinitiveEmailFailure,
    normalizeIdentifier,
  };
}

const defaultService = createOtpService();

module.exports = {
  ...defaultService,
  createOtpService,
  OtpServiceError,
  OTP_PURPOSES,
  OTP_TTL_BY_PURPOSE,
  COOLDOWN_SECONDS,
  MAX_ATTEMPTS_PER_OTP,
  SEND_LIMIT_MAX,
  SEND_LIMIT_WINDOW_SECONDS,
  VERIFY_LIMIT_MAX,
  VERIFY_LIMIT_WINDOW_SECONDS,
  PARTNER_REG_TOKEN_TTL_SECONDS,
};
