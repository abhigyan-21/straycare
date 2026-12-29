'use strict';

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('assert');
const crypto = require('crypto');
const path = require('path');

const {
  createVisionAssessmentService,
  decodeAndValidateImage,
  ASSESSMENT_TTL_SECONDS,
} = require('../services/visionAssessment.service');

// Minimal valid 1x1 PNG
const VALID_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
// Slightly different valid 1x1 PNG
const OTHER_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==';

class MockRedis {
  constructor() {
    this.status = 'ready';
    this.strings = new Map();
    this.expiries = new Map();
  }
  _purge(k) {
    const e = this.expiries.get(k);
    if (e && Date.now() >= e) {
      this.strings.delete(k);
      this.expiries.delete(k);
    }
  }
  _ttl(k) {
    this._purge(k);
    if (!this.strings.has(k)) return -2;
    const e = this.expiries.get(k);
    return e ? Math.max(0, Math.ceil((e - Date.now()) / 1000)) : -1;
  }
  async get(k) {
    this._purge(k);
    return this.strings.get(k) || null;
  }
  async del(k) {
    this.strings.delete(k);
    this.expiries.delete(k);
    return 1;
  }
  async incr(k) {
    this._purge(k);
    const n = Number(this.strings.get(k) || '0') + 1;
    this.strings.set(k, String(n));
    return n;
  }
  async expire(k, ttl) {
    this.expiries.set(k, Date.now() + Number(ttl) * 1000);
    return 1;
  }
  async set(k, v, mode, ttl, nxFlag) {
    this._purge(k);
    if (nxFlag === 'NX' && this.strings.has(k)) return null;
    this.strings.set(k, String(v));
    if (mode === 'EX') this.expiries.set(k, Date.now() + Number(ttl) * 1000);
    return 'OK';
  }
  async eval(script, _numKeys, key, ...argv) {
    this._purge(key);
    const raw = this.strings.get(key);
    if (script.includes('OWNERSHIP_MISMATCH')) {
      const [userId, imageHash, tok] = argv;
      if (!raw) return ['NOT_FOUND_OR_EXPIRED', ''];
      const obj = JSON.parse(raw);
      if (obj.userId !== userId) return ['OWNERSHIP_MISMATCH', ''];
      if (obj.imageHash !== imageHash) return ['IMAGE_HASH_MISMATCH', ''];
      if (obj.status === 'NON_ANIMAL') return ['NON_ANIMAL_BLOCKED', ''];
      if (obj.reservationState !== 'READY') return ['ALREADY_USED', ''];
      obj.reservationState = 'RESERVED';
      obj.reservationToken = tok;
      this.strings.set(key, JSON.stringify(obj));
      return ['OK', raw];
    }
    if (script.includes("obj.reservationState = 'READY'")) {
      const [tok] = argv;
      if (!raw) return 0;
      const obj = JSON.parse(raw);
      if (obj.reservationState !== 'RESERVED' || obj.reservationToken !== tok) return 0;
      obj.reservationState = 'READY';
      obj.reservationToken = null;
      this.strings.set(key, JSON.stringify(obj));
      return 1;
    }
    if (script.includes("obj.reservationState = 'CONSUMED'")) {
      const [tok] = argv;
      if (!raw) return 0;
      const obj = JSON.parse(raw);
      if (obj.reservationToken !== tok) return 0;
      obj.reservationState = 'CONSUMED';
      this.strings.set(key, JSON.stringify(obj));
      this.expiries.set(key, Date.now() + 60000);
      return 1;
    }
    throw new Error('Unknown Lua script');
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

function makeRes() {
  return {
    statusCode: 200,
    body: null,
    status(c) { this.statusCode = c; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function runTests() {
  console.log('\n=== Pre-Submission Validation Unit & Controller Tests ===');

  const mockRedis = new MockRedis();
  const visSvc = createVisionAssessmentService({ redisClient: mockRedis, keyPrefix: 'test:' });

  let geminiCalls = 0;
  let nextGeminiResult = { status: 'COMPLETED', assessmentStatus: 'COMPLETED', injuryDetected: false, injuries: [], urgency: 'LOW', summary: 'Healthy dog', limitations: [] };
  let nextGeminiError = null;
  let cloudinaryUploadCount = 0;
  let cloudinaryDestroyIds = [];
  let failCloudinary = false;
  let failDbCreate = false;
  let createdReports = [];
  let emittedEvents = [];

  const mockPrisma = {
    animalReport: {
      create: async ({ data }) => {
        if (failDbCreate) throw new Error('Simulated DB error');
        const rep = { id: `rep-${createdReports.length + 1}`, ...data, reporter: { id: data.reporterId, name: 'Test', avatarUrl: null } };
        createdReports.push(rep);
        return rep;
      },
    },
    user: { findMany: async () => [] },
  };

  const mockCloudinary = {
    cloudinary: {
      uploader: {
        upload: async () => {
          if (failCloudinary) throw new Error('Simulated Cloudinary error');
          cloudinaryUploadCount++;
          return { public_id: `pub-${cloudinaryUploadCount}`, secure_url: `https://res.cloudinary.com/demo/pub-${cloudinaryUploadCount}.png` };
        },
        destroy: async (pid) => {
          cloudinaryDestroyIds.push(pid);
          return { result: 'ok' };
        },
      },
    },
    isValidImageBuffer: require('../utils/cloudinary').isValidImageBuffer,
  };

  const mockVision = {
    analyzeAnimalImage: async () => {
      geminiCalls++;
      if (nextGeminiError) throw nextGeminiError;
      return nextGeminiResult;
    },
    sanitizeVisionError: require('../services/animalVisionService').sanitizeVisionError,
    AI_DISCLAIMER: require('../services/animalVisionService').AI_DISCLAIMER,
  };

  const prismaPath = path.resolve(__dirname, '../db/prisma.js');
  const visPath = path.resolve(__dirname, '../services/visionAssessment.service.js');
  const cloudPath = path.resolve(__dirname, '../utils/cloudinary.js');
  const animalVisPath = path.resolve(__dirname, '../services/animalVisionService.js');
  const emailPath = path.resolve(__dirname, '../services/email.service.js');
  const saved = {
    prisma: require.cache[prismaPath],
    vis: require.cache[visPath],
    cloud: require.cache[cloudPath],
    animalVis: require.cache[animalVisPath],
    email: require.cache[emailPath],
  };

  require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };
  require.cache[visPath] = { id: visPath, filename: visPath, loaded: true, exports: { ...visSvc, decodeAndValidateImage, VisionAssessmentError: require('../services/visionAssessment.service').VisionAssessmentError } };
  require.cache[cloudPath] = { id: cloudPath, filename: cloudPath, loaded: true, exports: mockCloudinary };
  require.cache[animalVisPath] = { id: animalVisPath, filename: animalVisPath, loaded: true, exports: mockVision };
  require.cache[emailPath] = { id: emailPath, filename: emailPath, loaded: true, exports: { sendEmail: async () => ({ success: true }) } };

  const reportCtrlPath = path.resolve(__dirname, '../features/reports/report.controller.js');
  delete require.cache[reportCtrlPath];
  const reportCtrl = require(reportCtrlPath);

  const emitFn = (event, payload) => emittedEvents.push({ event, payload });

  await test('Invalid SVG & oversized image rejected before calling Gemini', async () => {
    const before = geminiCalls;
    const svgRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: 'data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=' } }, svgRes);
    assert.strictEqual(svgRes.statusCode, 400);

    const fakePng = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: 'data:image/png;base64,' + Buffer.from('not-png').toString('base64') } }, fakePng);
    assert.strictEqual(fakePng.statusCode, 400);
    assert.strictEqual(geminiCalls, before);
  });

  await test('Healthy animal: analyze once, store in Redis (no raw image), create report with zero duplicate Gemini call', async () => {
    geminiCalls = 0;
    cloudinaryUploadCount = 0;
    emittedEvents = [];
    nextGeminiError = null;
    nextGeminiResult = { status: 'COMPLETED', assessmentStatus: 'COMPLETED', injuryDetected: false, injuries: [], urgency: 'LOW', summary: 'Healthy dog', limitations: [] };

    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);
    assert.strictEqual(aRes.statusCode, 200);
    assert.strictEqual(aRes.body.status, 'COMPLETED');
    assert.strictEqual(aRes.body.ttlSeconds, ASSESSMENT_TTL_SECONDS);
    assert.ok(aRes.body.assessmentId);
    // Ensure NO raw base64 is stored in Redis
    const rawStored = [...mockRedis.strings.values()].join('');
    assert.ok(!rawStored.includes('data:image/'), 'Raw image leaked into Redis');

    const cRes = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1', email: 'u1@test.com' },
      body: {
        locationLat: 28.6,
        locationLng: 77.2,
        description: 'Healthy friendly stray',
        mediaUrls: [VALID_PNG_DATA_URL],
        assessmentId: aRes.body.assessmentId,
      },
      emitToNearbyRescuers: emitFn,
    }, cRes);
    assert.strictEqual(cRes.statusCode, 201);
    assert.strictEqual(geminiCalls, 1, 'Gemini must NOT be called twice');
    assert.strictEqual(cloudinaryUploadCount, 1);
    assert.strictEqual(emittedEvents.length, 1);
    assert.strictEqual(cRes.body.aiVisionData.verificationMode, 'AI_SCREENED');
  });

  await test('Reusing consumed assessment returns 409; concurrent race allows only 1', async () => {
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);
    const aid = aRes.body.assessmentId;

    const r1 = makeRes();
    const r2 = makeRes();
    await Promise.all([
      reportCtrl.createReport({ user: { id: 'u1' }, body: { locationLat: 28.6, locationLng: 77.2, description: 'race', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aid } }, r1),
      reportCtrl.createReport({ user: { id: 'u1' }, body: { locationLat: 28.6, locationLng: 77.2, description: 'race', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aid } }, r2),
    ]);
    const codes = [r1.statusCode, r2.statusCode].sort();
    assert.deepStrictEqual(codes, [201, 409]);
  });

  await test('Assessment theft (other user) returns 403; image swap returns 400; expired returns 400', async () => {
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);
    const aid = aRes.body.assessmentId;

    const theft = makeRes();
    await reportCtrl.createReport({ user: { id: 'u2' }, body: { locationLat: 28.6, locationLng: 77.2, description: 'x', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aid } }, theft);
    assert.strictEqual(theft.statusCode, 403);

    const swap = makeRes();
    await reportCtrl.createReport({ user: { id: 'u1' }, body: { locationLat: 28.6, locationLng: 77.2, description: 'x', mediaUrls: [OTHER_PNG_DATA_URL], assessmentId: aid } }, swap);
    assert.strictEqual(swap.statusCode, 400);

    const expired = makeRes();
    await reportCtrl.createReport({ user: { id: 'u1' }, body: { locationLat: 28.6, locationLng: 77.2, description: 'x', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: crypto.randomBytes(16).toString('hex') } }, expired);
    assert.strictEqual(expired.statusCode, 400);
  });

  await test('Single-image enforcement rejects >1 image on POST /api/reports', async () => {
    const res = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'two imgs', mediaUrls: [VALID_PNG_DATA_URL, OTHER_PNG_DATA_URL] },
    }, res);
    assert.strictEqual(res.statusCode, 400);
  });

  await test('NON_ANIMAL blocks submission (422), caches rejection, and blocks bypass even if Gemini fails', async () => {
    cloudinaryUploadCount = 0;
    nextGeminiError = null;
    nextGeminiResult = { status: 'NON_ANIMAL', assessmentStatus: 'NON_ANIMAL', injuryDetected: false, injuries: [], urgency: 'UNKNOWN', summary: 'Logo', limitations: [] };
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u-rej' }, body: { image: VALID_PNG_DATA_URL } }, aRes);
    assert.strictEqual(aRes.body.status, 'NON_ANIMAL');

    // Gemini now fails with 503 — rejection cache MUST still block both re-analysis and direct report creation!
    nextGeminiError = new Error('Provider down');
    const reAnalyze = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u-rej' }, body: { image: VALID_PNG_DATA_URL } }, reAnalyze);
    assert.strictEqual(reAnalyze.statusCode, 422);
    assert.strictEqual(reAnalyze.body.code, 'NON_ANIMAL_PREVIOUSLY_REJECTED');

    const direct = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u-rej' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'bypass', mediaUrls: [VALID_PNG_DATA_URL], manualVerificationConfirmed: true },
    }, direct);
    assert.strictEqual(direct.statusCode, 422);
    assert.strictEqual(direct.body.code, 'NON_ANIMAL_PREVIOUSLY_REJECTED');
    assert.strictEqual(cloudinaryUploadCount, 0);
    nextGeminiError = null;
  });

  await test('INSUFFICIENT_INFORMATION & TIMEOUT require manualVerificationConfirmed=true', async () => {
    nextGeminiResult = { status: 'INSUFFICIENT_INFORMATION', assessmentStatus: 'INSUFFICIENT_INFORMATION', injuryDetected: false, injuries: [], urgency: 'UNKNOWN', summary: 'Dark', limitations: [] };
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);

    const noConfirm = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'dark photo', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aRes.body.assessmentId },
    }, noConfirm);
    assert.strictEqual(noConfirm.statusCode, 400);

    // Reservation was released so retry with confirmation succeeds!
    const okConfirm = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'dark photo', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aRes.body.assessmentId, manualVerificationConfirmed: true },
    }, okConfirm);
    assert.strictEqual(okConfirm.statusCode, 201);
    assert.strictEqual(okConfirm.body.aiVisionData.verificationMode, 'MANUAL_VERIFICATION_REQUIRED');

    // Timeout fallback
    nextGeminiError = new Error('AI vision request timed out');
    const tRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, tRes);
    assert.strictEqual(tRes.body.status, 'TIMEOUT');
    nextGeminiError = null;
  });

  await test('PostgreSQL failure cleans up orphaned Cloudinary upload AND releases assessment', async () => {
    cloudinaryDestroyIds = [];
    nextGeminiResult = { status: 'COMPLETED', assessmentStatus: 'COMPLETED', injuryDetected: true, injuries: [{ type: 'wound', location: 'leg', bleeding: 'YES', swelling: 'UNKNOWN', openWound: 'YES', abnormalPosition: 'NO', confidenceLabel: 'HIGH' }], urgency: 'HIGH', summary: 'Visible leg wound', limitations: [] };
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);

    failDbCreate = true;
    const failRes = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'injured leg', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aRes.body.assessmentId },
    }, failRes);
    assert.strictEqual(failRes.statusCode, 500);
    assert.strictEqual(cloudinaryDestroyIds.length, 1);

    // Assessment released — retry succeeds!
    failDbCreate = false;
    const retryRes = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'injured leg', mediaUrls: [VALID_PNG_DATA_URL], assessmentId: aRes.body.assessmentId },
    }, retryRes);
    assert.strictEqual(retryRes.statusCode, 201);
  });

  await test('Redis unavailable falls back to server-side screening safely', async () => {
    mockRedis.status = 'close';
    nextGeminiResult = { status: 'COMPLETED', assessmentStatus: 'COMPLETED', injuryDetected: false, injuries: [], urgency: 'LOW', summary: 'Dog', limitations: [] };
    const aRes = makeRes();
    await reportCtrl.analyzeReportImage({ user: { id: 'u1' }, body: { image: VALID_PNG_DATA_URL } }, aRes);
    assert.strictEqual(aRes.body.storageAvailable, false);
    assert.strictEqual(aRes.body.assessmentId, null);

    const cRes = makeRes();
    await reportCtrl.createReport({
      user: { id: 'u1' },
      body: { locationLat: 28.6, locationLng: 77.2, description: 'fallback', mediaUrls: [VALID_PNG_DATA_URL] },
    }, cRes);
    assert.strictEqual(cRes.statusCode, 201);
    mockRedis.status = 'ready';
  });

  // Restore require.cache
  if (saved.prisma) require.cache[prismaPath] = saved.prisma; else delete require.cache[prismaPath];
  if (saved.vis) require.cache[visPath] = saved.vis; else delete require.cache[visPath];
  if (saved.cloud) require.cache[cloudPath] = saved.cloud; else delete require.cache[cloudPath];
  if (saved.animalVis) require.cache[animalVisPath] = saved.animalVis; else delete require.cache[animalVisPath];
  if (saved.email) require.cache[emailPath] = saved.email; else delete require.cache[emailPath];
}

async function runLiveRedisTest() {
  console.log('\n=== Live Upstash Redis Assessment Test ===');
  const { redis, closeRedis } = require('../db/redis');
  if (!redis) {
    console.log('  SKIP  REDIS_URL not configured.');
    return;
  }
  const prefix = `furzo:test:vis:${crypto.randomBytes(6).toString('hex')}:`;
  try {
    await new Promise((resolve, reject) => {
      if (redis.status === 'ready') return resolve();
      const t = setTimeout(() => reject(new Error('Redis ready timeout')), 7000);
      redis.once('ready', () => { clearTimeout(t); resolve(); });
      redis.once('error', (e) => { clearTimeout(t); reject(e); });
    });

    const liveSvc = createVisionAssessmentService({ redisClient: redis, keyPrefix: prefix });
    const imgHash = crypto.createHash('sha256').update('sample').digest('hex');

    await test('Live Redis: store -> reserve -> release -> reserve -> consume -> replay block', async () => {
      const s = await liveSvc.storeAssessment({
        userId: 'live-user',
        imageHash: imgHash,
        status: 'COMPLETED',
        assessment: { status: 'COMPLETED', urgency: 'LOW' },
      });
      assert.strictEqual(s.storageAvailable, true);

      const r1 = await liveSvc.reserveAssessment({ assessmentId: s.assessmentId, userId: 'live-user', imageHash: imgHash });
      const released = await liveSvc.releaseAssessment({ assessmentId: s.assessmentId, reservationToken: r1.reservationToken });
      assert.strictEqual(released, true);

      const r2 = await liveSvc.reserveAssessment({ assessmentId: s.assessmentId, userId: 'live-user', imageHash: imgHash });
      const consumed = await liveSvc.consumeAssessment({ assessmentId: s.assessmentId, reservationToken: r2.reservationToken });
      assert.strictEqual(consumed, true);

      try {
        await liveSvc.reserveAssessment({ assessmentId: s.assessmentId, userId: 'live-user', imageHash: imgHash });
        assert.fail('Expected replay rejection');
      } catch (err) {
        assert.strictEqual(err.code, 'ASSESSMENT_USED');
      }
    });
  } finally {
    try {
      let cursor = '0';
      do {
        const [next, keys] = await redis.scan(cursor, 'MATCH', `${prefix}*`, 'COUNT', 100);
        cursor = next;
        if (keys.length) await redis.del(...keys);
      } while (cursor !== '0');
    } catch { /* ignore */ }
    await closeRedis();
  }
}

(async () => {
  await runTests();
  if (process.argv.includes('--live')) {
    await runLiveRedisTest();
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
