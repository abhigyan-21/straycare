'use strict';

require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const assert = require('assert');
const fs = require('fs');
const path = require('path');

const {
  analyzeAnimalImage,
  validateVisionResponse,
  sanitizeVisionError,
  getConfiguredModel,
  AI_DISCLAIMER,
} = require('../services/animalVisionService');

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

async function runMockTests() {
  console.log('\n=== Gemini Vision Validation & Error Handling Tests (Mocked) ===');

  await test('validateVisionResponse enforces enums, strips extra keys, stamps disclaimer', async () => {
    const out = validateVisionResponse({
      assessmentStatus: 'completed',
      animalType: 'dog',
      breed: 'mixed',
      ageCategory: 'adult',
      injuryDetected: true,
      injuries: [{
        type: 'limp',
        location: 'front left leg',
        bleeding: 'no',
        swelling: 'maybe',
        openWound: 'NO',
        abnormalPosition: 'yes',
        confidenceLabel: '0.99', // invalid -> UNKNOWN
        extraField: 'strip-me',
      }],
      mobility: { observation: 'standing', confidenceLabel: 'high' },
      visibleDistress: 'mild',
      urgency: 'severe', // invalid -> UNKNOWN
      summary: 'Visible limp reported.',
      limitations: ['Single image'],
      unexpected: 'ignore-me',
    }, 'gemini-2.5-flash');

    assert.strictEqual(out.status, 'COMPLETED');
    assert.strictEqual(out.urgency, 'UNKNOWN');
    assert.strictEqual(out.injuries[0].bleeding, 'NO');
    assert.strictEqual(out.injuries[0].swelling, 'UNKNOWN');
    assert.strictEqual(out.injuries[0].confidenceLabel, 'UNKNOWN');
    assert.strictEqual('extraField' in out.injuries[0], false);
    assert.strictEqual('unexpected' in out, false);
    assert.strictEqual(out.mobility.confidenceLabel, 'HIGH');
    assert.strictEqual(out.disclaimer, AI_DISCLAIMER);
    assert.strictEqual(out.modelUsed, 'gemini-2.5-flash');
  });

  await test('NON_ANIMAL forces injuryDetected=false, empty injuries, urgency=UNKNOWN', async () => {
    const out = validateVisionResponse({
      assessmentStatus: 'NON_ANIMAL',
      injuryDetected: true,
      injuries: [{ type: 'cut', location: 'leg' }],
      urgency: 'CRITICAL',
      summary: 'This is a building.',
    }, 'gemini-2.5-flash');
    assert.strictEqual(out.status, 'NON_ANIMAL');
    assert.strictEqual(out.injuryDetected, false);
    assert.strictEqual(out.injuries.length, 0);
    assert.strictEqual(out.urgency, 'UNKNOWN');
  });

  await test('sanitizeVisionError hides raw provider messages', async () => {
    const err429 = sanitizeVisionError({ status: 429, message: 'Quota exceeded for key AIzaSECRET' });
    assert.strictEqual(err429.errorCode, 'RATE_LIMITED');
    assert.ok(!JSON.stringify(err429).includes('AIzaSECRET'));

    const errTimeout = sanitizeVisionError(new Error('AI vision request timed out'));
    assert.strictEqual(errTimeout.errorCode, 'TIMEOUT');

    const errBad = sanitizeVisionError(new SyntaxError('Unexpected token'));
    assert.strictEqual(errBad.errorCode, 'INVALID_RESPONSE');
  });

  await test('analyzeAnimalImage handles malformed JSON from provider', async () => {
    const fakeClient = {
      models: { generateContent: async () => ({ text: 'not-valid-json' }) },
    };
    try {
      await analyzeAnimalImage('data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'test', { aiClient: fakeClient });
      assert.fail('Expected SyntaxError');
    } catch (err) {
      const safe = sanitizeVisionError(err);
      assert.strictEqual(safe.errorCode, 'INVALID_RESPONSE');
    }
  });
}

async function runLiveTests() {
  console.log(`\n=== Live Gemini Vision Tests (Model: ${getConfiguredModel()}) ===`);

  const dogPath = path.resolve(__dirname, '../../frontend/src/assets/dogImg.webp');
  const logoPath = path.resolve(__dirname, '../../frontend/src/assets/straycare_logo.webp');
  // 1x1 blank PNG for unclear/insufficient-information test
  const blankPng = 'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const cases = [
    { label: 'Healthy animal (dogImg.webp)', dataUrl: 'data:image/webp;base64,' + fs.readFileSync(dogPath).toString('base64'), desc: 'Healthy stray dog standing outdoors.' },
    { label: 'Non-animal (straycare_logo.webp)', dataUrl: 'data:image/webp;base64,' + fs.readFileSync(logoPath).toString('base64'), desc: 'Logo graphic uploaded by mistake.' },
    { label: 'Unclear / blank (1x1 PNG)', dataUrl: blankPng, desc: 'Very blurry dark image.' },
  ];

  for (const c of cases) {
    const t0 = Date.now();
    try {
      const result = await analyzeAnimalImage(c.dataUrl, c.desc);
      console.log(`\n--- ${c.label} | ${Date.now() - t0} ms | status=${result.status} | urgency=${result.urgency} ---`);
      console.log(JSON.stringify(result, null, 2));
      passed++;
    } catch (err) {
      const safe = sanitizeVisionError(err);
      console.error(`\n--- ${c.label} | ${Date.now() - t0} ms | ERROR=${safe.errorCode} (${err.status || ''}) ---`);
      console.error(safe.message);
      failed++;
    }
  }
}

(async () => {
  await runMockTests();
  if (process.argv.includes('--live')) {
    await runLiveTests();
  }
  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
})();
