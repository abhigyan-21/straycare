'use strict';

const crypto = require('crypto');
const { redis: defaultRedis } = require('../db/redis');
const { isValidImageBuffer } = require('../utils/cloudinary');

const ASSESSMENT_TTL_SECONDS = 15 * 60; // 15 minutes
const REJECTION_TTL_SECONDS = 15 * 60;  // 15 minutes
const INFLIGHT_TTL_SECONDS = 30;        // 30 seconds concurrent-call guard
const MAX_IMAGE_BYTES = 5 * 1024 * 1024; // 5 MB decoded
const MAX_IMAGE_DIMENSION = 4096;
const MAX_IMAGE_PIXELS = 4096 * 4096;   // 16 MP max
const ALLOWED_IMAGE_MIMES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/gif']);

const QUOTA_WINDOW_SECONDS = 15 * 60;
const QUOTA_GLOBAL_MAX = 100;
const QUOTA_IP_MAX = 20;
const QUOTA_USER_MAX = 12;

class VisionAssessmentError extends Error {
  constructor(code, message, statusCode = 400) {
    super(message);
    this.name = 'VisionAssessmentError';
    this.code = code;
    this.statusCode = statusCode;
  }
}

const RESERVE_ASSESSMENT_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then
  return { 'NOT_FOUND_OR_EXPIRED', '' }
end

local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' then
  return { 'NOT_FOUND_OR_EXPIRED', '' }
end

if obj.userId ~= ARGV[1] then
  return { 'OWNERSHIP_MISMATCH', '' }
end

if obj.imageHash ~= ARGV[2] then
  return { 'IMAGE_HASH_MISMATCH', '' }
end

if obj.status == 'NON_ANIMAL' then
  return { 'NON_ANIMAL_BLOCKED', '' }
end

if obj.reservationState ~= 'READY' then
  return { 'ALREADY_USED', '' }
end

obj.reservationState = 'RESERVED'
obj.reservationToken = ARGV[3]

local ttl = redis.call('TTL', KEYS[1])
if ttl < 1 then ttl = 60 end
redis.call('SET', KEYS[1], cjson.encode(obj), 'EX', ttl)

return { 'OK', raw }
`;

const RELEASE_ASSESSMENT_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' then return 0 end
if obj.reservationState ~= 'RESERVED' or obj.reservationToken ~= ARGV[1] then
  return 0
end
obj.reservationState = 'READY'
obj.reservationToken = cjson.null
local ttl = redis.call('TTL', KEYS[1])
if ttl < 1 then ttl = 60 end
redis.call('SET', KEYS[1], cjson.encode(obj), 'EX', ttl)
return 1
`;

const CONSUME_ASSESSMENT_LUA = `
local raw = redis.call('GET', KEYS[1])
if not raw then return 0 end
local ok, obj = pcall(cjson.decode, raw)
if not ok or type(obj) ~= 'table' then return 0 end
if obj.reservationToken ~= ARGV[1] then return 0 end
obj.reservationState = 'CONSUMED'
redis.call('SET', KEYS[1], cjson.encode(obj), 'EX', 60)
return 1
`;

/**
 * Pure-JS image dimension reader (PNG, GIF, JPEG, WEBP) to reject
 * absurd decompression-bomb dimensions without extra native dependencies.
 */
function parseImageDimensions(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer)) return null;
  try {
    if (mimeType === 'image/png' && buffer.length >= 24) {
      return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    }
    if (mimeType === 'image/gif' && buffer.length >= 10) {
      return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    }
    if (mimeType === 'image/webp' && buffer.length >= 30) {
      const chunk = buffer.subarray(12, 16).toString('ascii');
      if (chunk === 'VP8X') {
        const w = 1 + (buffer[24] | (buffer[25] << 8) | (buffer[26] << 16));
        const h = 1 + (buffer[27] | (buffer[28] << 8) | (buffer[29] << 16));
        return { width: w, height: h };
      }
      if (chunk === 'VP8 ' && buffer.length >= 30) {
        return {
          width: buffer.readUInt16LE(26) & 0x3fff,
          height: buffer.readUInt16LE(28) & 0x3fff,
        };
      }
      if (chunk === 'VP8L' && buffer.length >= 25) {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      return null;
    }
    if (mimeType === 'image/jpeg') {
      let i = 2;
      while (i + 9 < buffer.length) {
        if (buffer[i] !== 0xff) { i++; continue; }
        const marker = buffer[i + 1];
        if (marker === 0xc0 || marker === 0xc1 || marker === 0xc2) {
          return { height: buffer.readUInt16BE(i + 5), width: buffer.readUInt16BE(i + 7) };
        }
        const len = buffer.readUInt16BE(i + 2);
        if (len < 2) break;
        i += 2 + len;
      }
      return null;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Validate a Base64 image data URL, verify magic bytes, dimensions, and SHA-256 of decoded bytes.
 */
function decodeAndValidateImage(imageDataUrl) {
  if (typeof imageDataUrl !== 'string') {
    throw new VisionAssessmentError('INVALID_IMAGE', 'Image data URL is required.', 400);
  }
  const match = imageDataUrl.match(/^data:(image\/(?:jpeg|png|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/);
  if (!match) {
    throw new VisionAssessmentError('UNSUPPORTED_IMAGE_TYPE', 'Only valid JPEG, PNG, WEBP, or GIF images are allowed.', 400);
  }
  const mimeType = match[1];
  if (!ALLOWED_IMAGE_MIMES.has(mimeType)) {
    throw new VisionAssessmentError('UNSUPPORTED_IMAGE_TYPE', 'Unsupported image format.', 400);
  }

  const cleanBase64 = match[2].replace(/\s+/g, '');
  const buffer = Buffer.from(cleanBase64, 'base64');
  if (buffer.length === 0) {
    throw new VisionAssessmentError('INVALID_IMAGE', 'Image file is empty or corrupted.', 400);
  }
  if (buffer.length > MAX_IMAGE_BYTES) {
    throw new VisionAssessmentError('IMAGE_TOO_LARGE', 'Image exceeds maximum allowed size of 5 MB.', 413);
  }
  if (!isValidImageBuffer(buffer)) {
    throw new VisionAssessmentError('CORRUPTED_IMAGE', 'Image content does not match a valid image format.', 400);
  }

  const dims = parseImageDimensions(buffer, mimeType);
  if (dims) {
    if (dims.width < 1 || dims.height < 1 || dims.width > MAX_IMAGE_DIMENSION || dims.height > MAX_IMAGE_DIMENSION) {
      throw new VisionAssessmentError('INVALID_DIMENSIONS', `Image dimensions must be between 1 and ${MAX_IMAGE_DIMENSION} pixels.`, 400);
    }
    if (dims.width * dims.height > MAX_IMAGE_PIXELS) {
      throw new VisionAssessmentError('INVALID_DIMENSIONS', 'Image resolution exceeds maximum allowed pixel limit (16 MP).', 400);
    }
  }

  const imageHash = crypto.createHash('sha256').update(buffer).digest('hex');
  return {
    mimeType,
    buffer,
    sizeBytes: buffer.length,
    dimensions: dims,
    imageHash,
    normalizedDataUrl: `data:${mimeType};base64,${cleanBase64}`,
  };
}

function createVisionAssessmentService({
  redisClient = defaultRedis,
  keyPrefix = process.env.VISION_KEY_PREFIX || '',
} = {}) {
  // In-memory fallback counters when Redis is unavailable (shared quota never bypassed!)
  const memCounters = new Map();
  const memInflight = new Set();

  function keyFor(assessmentId) {
    return `${keyPrefix}vision:assessment:${assessmentId}`;
  }
  function rejectKeyFor(userId, imageHash) {
    return `${keyPrefix}vision:reject:${String(userId)}:${imageHash}`;
  }
  function inflightKeyFor(userId, imageHash) {
    return `${keyPrefix}vision:inflight:${String(userId)}:${imageHash}`;
  }

  function isReady() {
    return Boolean(redisClient && redisClient.status === 'ready');
  }

  function checkMemCounter(key, max, windowSec) {
    const now = Date.now();
    const cur = memCounters.get(key);
    if (!cur || now >= cur.expiresAt) {
      memCounters.set(key, { count: 1, expiresAt: now + windowSec * 1000 });
      return true;
    }
    if (cur.count >= max) return false;
    cur.count += 1;
    return true;
  }

  /**
   * Shared per-user, per-IP, and global rate limit check called immediately before
   * EVERY Gemini Vision invocation (prevents direct /api/reports quota bypass).
   */
  async function consumeVisionQuota({ userId, ip }) {
    const uKey = `${keyPrefix}vision:rl:user:${String(userId || 'anon')}`;
    const iKey = `${keyPrefix}vision:rl:ip:${String(ip || 'unknown')}`;
    const gKey = `${keyPrefix}vision:rl:global`;

    if (isReady()) {
      try {
        const checks = [
          [gKey, QUOTA_GLOBAL_MAX],
          [iKey, QUOTA_IP_MAX],
          [uKey, QUOTA_USER_MAX],
        ];
        for (const [k, max] of checks) {
          const count = await redisClient.incr(k);
          if (count === 1) await redisClient.expire(k, QUOTA_WINDOW_SECONDS);
          if (count > max) {
            throw new VisionAssessmentError(
              'VISION_RATE_LIMITED',
              'AI image analysis limit reached. Please try again in a few minutes.',
              429
            );
          }
        }
        return true;
      } catch (err) {
        if (err instanceof VisionAssessmentError) throw err;
        // Fall through to in-memory limiter if Redis errors mid-call
      }
    }

    if (
      !checkMemCounter(gKey, QUOTA_GLOBAL_MAX, QUOTA_WINDOW_SECONDS) ||
      !checkMemCounter(iKey, QUOTA_IP_MAX, QUOTA_WINDOW_SECONDS) ||
      !checkMemCounter(uKey, QUOTA_USER_MAX, QUOTA_WINDOW_SECONDS)
    ) {
      throw new VisionAssessmentError(
        'VISION_RATE_LIMITED',
        'AI image analysis limit reached. Please try again in a few minutes.',
        429
      );
    }
    return true;
  }

  async function acquireInflightLock({ userId, imageHash }) {
    const key = inflightKeyFor(userId, imageHash);
    if (isReady()) {
      try {
        const ok = await redisClient.set(key, '1', 'EX', INFLIGHT_TTL_SECONDS, 'NX');
        return ok === 'OK';
      } catch { /* fall through */ }
    }
    if (memInflight.has(key)) return false;
    memInflight.add(key);
    return true;
  }

  async function releaseInflightLock({ userId, imageHash }) {
    const key = inflightKeyFor(userId, imageHash);
    memInflight.delete(key);
    if (isReady()) {
      try { await redisClient.del(key); } catch { /* ignore */ }
    }
  }

  async function recordNonAnimalRejection({ userId, imageHash }) {
    if (!isReady()) return false;
    try {
      await redisClient.set(rejectKeyFor(userId, imageHash), '1', 'EX', REJECTION_TTL_SECONDS);
      return true;
    } catch {
      return false;
    }
  }

  async function isImagePreviouslyRejected({ userId, imageHash }) {
    if (!isReady()) return false;
    try {
      const val = await redisClient.get(rejectKeyFor(userId, imageHash));
      return Boolean(val);
    } catch {
      return false;
    }
  }

  async function storeAssessment({ userId, imageHash, status, assessment }) {
    const assessmentId = crypto.randomBytes(16).toString('hex');
    const now = new Date();
    const expiresAt = new Date(now.getTime() + ASSESSMENT_TTL_SECONDS * 1000);

    if (status === 'NON_ANIMAL') {
      await recordNonAnimalRejection({ userId, imageHash });
    }

    if (!isReady()) {
      return {
        assessmentId: null,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds: ASSESSMENT_TTL_SECONDS,
        storageAvailable: false,
      };
    }

    const record = {
      assessmentId,
      userId: String(userId),
      imageHash,
      status,
      assessment,
      createdAt: now.toISOString(),
      expiresAt: expiresAt.toISOString(),
      reservationState: 'READY',
      reservationToken: null,
    };

    try {
      await redisClient.set(keyFor(assessmentId), JSON.stringify(record), 'EX', ASSESSMENT_TTL_SECONDS);
      return {
        assessmentId,
        expiresAt: record.expiresAt,
        ttlSeconds: ASSESSMENT_TTL_SECONDS,
        storageAvailable: true,
      };
    } catch (err) {
      console.warn(`[VisionAssessment] Failed to store in Redis: ${err.code || err.message}`);
      return {
        assessmentId: null,
        expiresAt: expiresAt.toISOString(),
        ttlSeconds: ASSESSMENT_TTL_SECONDS,
        storageAvailable: false,
      };
    }
  }

  async function reserveAssessment({ assessmentId, userId, imageHash }) {
    if (!assessmentId || typeof assessmentId !== 'string' || !/^[a-f0-9]{32}$/.test(assessmentId)) {
      throw new VisionAssessmentError('INVALID_ASSESSMENT_ID', 'Invalid or expired image assessment ID.', 400);
    }
    if (!isReady()) {
      throw new VisionAssessmentError('REDIS_UNAVAILABLE', 'Temporary assessment storage unavailable.', 503);
    }

    const reservationToken = crypto.randomBytes(12).toString('hex');
    let result;
    try {
      result = await redisClient.eval(
        RESERVE_ASSESSMENT_LUA,
        1,
        keyFor(assessmentId),
        String(userId),
        imageHash,
        reservationToken
      );
    } catch (err) {
      console.warn(`[VisionAssessment] Reserve failed: ${err.code || err.message}`);
      throw new VisionAssessmentError('REDIS_UNAVAILABLE', 'Temporary assessment storage unavailable.', 503);
    }

    const [code, rawJson] = result || [];
    if (code === 'NOT_FOUND_OR_EXPIRED') {
      throw new VisionAssessmentError('ASSESSMENT_EXPIRED', 'Image analysis expired or was not found. Please re-analyze the image.', 400);
    }
    if (code === 'OWNERSHIP_MISMATCH') {
      throw new VisionAssessmentError('ASSESSMENT_FORBIDDEN', 'You do not have permission to use this image assessment.', 403);
    }
    if (code === 'IMAGE_HASH_MISMATCH') {
      throw new VisionAssessmentError('IMAGE_MISMATCH', 'Submitted image does not match the analyzed image. Please re-analyze.', 400);
    }
    if (code === 'NON_ANIMAL_BLOCKED') {
      throw new VisionAssessmentError('NON_ANIMAL', 'No animal was detected in this image. Please upload a clear photograph of the animal.', 422);
    }
    if (code === 'ALREADY_USED') {
      throw new VisionAssessmentError('ASSESSMENT_USED', 'This image assessment has already been used or is being submitted.', 409);
    }
    if (code !== 'OK') {
      throw new VisionAssessmentError('REDIS_UNAVAILABLE', 'Could not reserve image assessment.', 503);
    }

    const parsed = JSON.parse(rawJson);
    return {
      reservationToken,
      status: parsed.status,
      assessment: parsed.assessment,
      createdAt: parsed.createdAt,
      expiresAt: parsed.expiresAt,
    };
  }

  async function releaseAssessment({ assessmentId, reservationToken }) {
    if (!assessmentId || !reservationToken || !isReady()) return false;
    try {
      const res = await redisClient.eval(RELEASE_ASSESSMENT_LUA, 1, keyFor(assessmentId), reservationToken);
      return Number(res) === 1;
    } catch {
      return false;
    }
  }

  async function consumeAssessment({ assessmentId, reservationToken }) {
    if (!assessmentId || !reservationToken || !isReady()) return false;
    try {
      const res = await redisClient.eval(CONSUME_ASSESSMENT_LUA, 1, keyFor(assessmentId), reservationToken);
      return Number(res) === 1;
    } catch {
      return false;
    }
  }

  return {
    consumeVisionQuota,
    acquireInflightLock,
    releaseInflightLock,
    recordNonAnimalRejection,
    isImagePreviouslyRejected,
    storeAssessment,
    reserveAssessment,
    releaseAssessment,
    consumeAssessment,
    isReady,
  };
}

const defaultService = createVisionAssessmentService();

module.exports = {
  ...defaultService,
  createVisionAssessmentService,
  decodeAndValidateImage,
  parseImageDimensions,
  VisionAssessmentError,
  ASSESSMENT_TTL_SECONDS,
  REJECTION_TTL_SECONDS,
  MAX_IMAGE_BYTES,
  MAX_IMAGE_DIMENSION,
  MAX_IMAGE_PIXELS,
};
