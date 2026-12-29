'use strict';

const assert = require('assert');
const path = require('path');

const {
  sanitizeUser,
  sanitizeReportForBroadcast,
  canManagePartnerResource,
  isAuthorizedReportParticipant,
  isValidLatLng,
} = require('../utils/serializers');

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
    headers: {},
    body: null,
    status(c) { this.statusCode = c; return this; },
    set(k, v) { this.headers[k] = v; return this; },
    json(b) { this.body = b; return this; },
  };
}

async function run() {
  console.log('\n=== Phase 1 Serializer & Auth Helper Tests ===');

  await test('sanitizeUser strips all sensitive auth columns', async () => {
    const clean = sanitizeUser({
      id: 'u1',
      name: 'Test',
      password: 'hash',
      refreshToken: 'rt',
      fcmToken: 'fcm',
      emailOtp: '123456',
      emailOtpExpiry: new Date(),
      phoneOtp: '654321',
      phoneOtpExpiry: new Date(),
    });
    assert.strictEqual(clean.id, 'u1');
    for (const k of ['password', 'refreshToken', 'fcmToken', 'emailOtp', 'emailOtpExpiry', 'phoneOtp', 'phoneOtpExpiry']) {
      assert.strictEqual(k in clean, false, `Expected ${k} to be stripped`);
    }
  });

  await test('sanitizeReportForBroadcast removes reporter PII/secrets', async () => {
    const safe = sanitizeReportForBroadcast({
      id: 'r1',
      reporter: { id: 'u1', name: 'A', avatarUrl: 'x', phone: '999', email: 'a@b.com', password: 'hash' },
      rescuer: { id: 'u2', name: 'B', phone: '888', email: 'b@b.com', refreshToken: 'rt' },
    });
    assert.deepStrictEqual(safe.reporter, { id: 'u1', name: 'A', avatarUrl: 'x' });
    assert.deepStrictEqual(safe.rescuer, { id: 'u2', name: 'B', avatarUrl: null });
  });

  await test('canManagePartnerResource and isAuthorizedReportParticipant enforce role & partnerId', async () => {
    const vetA = { id: 'v1', role: 'VET', partnerId: 'pA' };
    const vetB = { id: 'v2', role: 'VET', partnerId: 'pB' };
    const admin = { id: 'a1', role: 'ADMIN', partnerId: null };
    const user = { id: 'u1', role: 'USER', partnerId: null };

    assert.strictEqual(canManagePartnerResource(vetA, 'pA'), true);
    assert.strictEqual(canManagePartnerResource(vetB, 'pA'), false);
    assert.strictEqual(canManagePartnerResource(admin, 'pA'), true);
    assert.strictEqual(canManagePartnerResource(user, 'pA'), false);

    const rep = { reporterId: 'u1', assignedRescuerId: 'res1', assignedPartnerId: 'pA' };
    assert.strictEqual(isAuthorizedReportParticipant(user, rep), true);
    assert.strictEqual(isAuthorizedReportParticipant({ id: 'res1', role: 'RESCUER' }, rep), true);
    assert.strictEqual(isAuthorizedReportParticipant(vetA, rep), true);
    assert.strictEqual(isAuthorizedReportParticipant(vetB, rep), false);
    assert.strictEqual(isAuthorizedReportParticipant({ id: 'other', role: 'USER' }, rep), false);
  });

  await test('isValidLatLng validates bounds and rejects NaN', async () => {
    assert.strictEqual(isValidLatLng(28.6139, 77.209), true);
    assert.strictEqual(isValidLatLng(91, 77), false);
    assert.strictEqual(isValidLatLng(28, 181), false);
    assert.strictEqual(isValidLatLng('abc', 77), false);
  });

  console.log('\n=== Phase 1 Controller Security Tests (Mocked Prisma) ===');

  const campaigns = new Map([
    ['camp-a', { id: 'camp-a', title: 'Help A', partnerId: 'pA', createdBy: 'v1', raisedAmount: 100, _count: { donations: 0 } }],
    ['camp-with-donations', { id: 'camp-with-donations', title: 'Keep History', partnerId: 'pA', createdBy: 'v1', raisedAmount: 500, _count: { donations: 2 } }],
  ]);
  const createdDonations = [];
  let lastCampaignUpdateData = null;
  let lastUserUpdateData = null;

  const mockPrisma = {
    campaign: {
      findUnique: async ({ where }) => campaigns.get(where.id) || null,
      findFirst: async () => campaigns.get('camp-a'),
      update: async ({ where, data }) => {
        lastCampaignUpdateData = data;
        const c = campaigns.get(where.id);
        return { ...c, ...data, raisedAmount: data.raisedAmount?.increment ? c.raisedAmount + data.raisedAmount.increment : c.raisedAmount };
      },
      delete: async ({ where }) => {
        const c = campaigns.get(where.id);
        campaigns.delete(where.id);
        return c;
      },
    },
    campaignVolunteer: { deleteMany: async () => ({ count: 0 }) },
    donation: {
      create: async ({ data }) => { createdDonations.push(data); return data; },
    },
    $transaction: async (ops) => Promise.all(ops),
    animalReport: {
      findUnique: async ({ where }) => {
        if (where.id !== 'rep-1') return null;
        return {
          id: 'rep-1',
          reporterId: 'u-rep',
          assignedRescuerId: 'res-1',
          assignedPartnerId: 'pA',
          status: 'ASSIGNED',
          rescuePhase: 'HEADING_TO_ANIMAL',
          description: 'Injured dog',
          mediaUrls: [],
          locationLat: 28.6,
          locationLng: 77.2,
          rescuerLat: 28.61,
          rescuerLng: 77.21,
          reporter: { id: 'u-rep', name: 'Reporter', phone: '9999999999', avatarUrl: null },
          partner: { id: 'pA', name: 'Clinic A', city: 'Delhi', state: 'DL', phone: '8888888888' },
          medicalRecords: [{ id: 'm1', diagnosis: 'secret' }],
          pet: null,
        };
      },
      update: async ({ where, data }) => ({ id: where.id, ...data }),
    },
    user: {
      findUnique: async ({ where }) => {
        if (where.id === 'res-1') return { id: 'res-1', name: 'Rescuer', email: 'res@test.com', phone: '777', contact: '777', partnerId: 'pA' };
        if (where.id === 'u-email') return { id: 'u-email', role: 'USER', partnerId: null, email: 'old@test.com' };
        if (where.email) return null;
        return null;
      },
      update: async ({ data }) => { lastUserUpdateData = data; return { id: 'u-email', password: 'secret', refreshToken: 'rt', ...data }; },
    },
  };

  const prismaPath = path.resolve(__dirname, '../db/prisma.js');
  const savedPrisma = require.cache[prismaPath];
  require.cache[prismaPath] = { id: prismaPath, filename: prismaPath, loaded: true, exports: mockPrisma };

  const fundingCtrl = require('../features/funding/funding.controller');
  const reportCtrl = require('../features/reports/report.controller');
  const authCtrl = require('../features/auth/auth.controller');

  await test('PAYMENT_MODE unset defaults to disabled and blocks all Razorpay & mock routes', async () => {
    delete process.env.PAYMENT_MODE;
    for (const handler of [
      fundingCtrl.createDonationOrder,
      fundingCtrl.confirmSplit,
      fundingCtrl.createHubSubscription,
      fundingCtrl.handleRazorpayWebhook,
      fundingCtrl.mockDonateCampaign,
    ]) {
      const res = makeRes();
      await handler({ params: { id: 'camp-a' }, body: { amount: 100 }, user: { id: 'u1' } }, res);
      assert.strictEqual(res.statusCode, 503);
    }
  });

  await test('PAYMENT_MODE=live remains blocked (503) until live checklist is completed', async () => {
    process.env.PAYMENT_MODE = 'live';
    const res = makeRes();
    await fundingCtrl.createDonationOrder({ body: { amount: 100 }, user: { id: 'u1' } }, res);
    assert.strictEqual(res.statusCode, 503);
    assert.strictEqual(res.body.paymentMode, 'live_blocked');
  });

  await test('PAYMENT_MODE=mock records SELF_REPORTED + MOCK_DEMO_ prefix (never WEBHOOK_VERIFIED) and validates amount', async () => {
    process.env.PAYMENT_MODE = 'mock';
    const bad = makeRes();
    await fundingCtrl.mockDonateCampaign({ params: { id: 'camp-a' }, body: { amount: -5 }, user: { id: 'u1' } }, bad);
    assert.strictEqual(bad.statusCode, 400);

    const tooBig = makeRes();
    await fundingCtrl.mockDonateCampaign({ params: { id: 'camp-a' }, body: { amount: 99999999 }, user: { id: 'u1' } }, tooBig);
    assert.strictEqual(tooBig.statusCode, 400);

    const ok = makeRes();
    await fundingCtrl.mockDonateCampaign({ params: { id: 'camp-a' }, body: { amount: 250 }, user: { id: 'u1' } }, ok);
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(ok.body.isSimulated, true);
    assert.strictEqual(createdDonations[0].status, 'SELF_REPORTED');
    assert.ok(createdDonations[0].razorpayPaymentLinkId.startsWith('MOCK_DEMO_'));
  });

  await test('Campaign update blocks cross-partner IDOR and mass assignment', async () => {
    const cross = makeRes();
    await fundingCtrl.updateCampaign({ params: { id: 'camp-a' }, user: { id: 'v2', role: 'VET', partnerId: 'pB' }, body: { title: 'Hacked' } }, cross);
    assert.strictEqual(cross.statusCode, 403);

    const ok = makeRes();
    await fundingCtrl.updateCampaign({
      params: { id: 'camp-a' },
      user: { id: 'v1', role: 'VET', partnerId: 'pA' },
      body: { title: 'Updated', raisedAmount: 999999, partnerId: 'pB', createdBy: 'evil' },
    }, ok);
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(lastCampaignUpdateData.title, 'Updated');
    assert.strictEqual(lastCampaignUpdateData.raisedAmount, undefined);
    assert.strictEqual(lastCampaignUpdateData.partnerId, undefined);
    assert.strictEqual(lastCampaignUpdateData.createdBy, undefined);
  });

  await test('Campaign delete archives instead of deleting when donations exist', async () => {
    const res = makeRes();
    await fundingCtrl.deleteCampaign({ params: { id: 'camp-with-donations' }, user: { id: 'v1', role: 'VET', partnerId: 'pA' } }, res);
    assert.strictEqual(res.statusCode, 200);
    assert.strictEqual(res.body.archived, true);
    assert.strictEqual(lastCampaignUpdateData.status, 'PAUSED');
  });

  await test('Report GET /:id returns restricted public view without PII or live rescuer coords', async () => {
    const pub = makeRes();
    await reportCtrl.getReportById({ params: { id: 'rep-1' }, user: null }, pub);
    assert.strictEqual(pub.statusCode, 200);
    assert.strictEqual(pub.body.isRestrictedView, true);
    assert.strictEqual(pub.body.reporter, undefined);
    assert.strictEqual(pub.body.rescuer, undefined);
    assert.strictEqual(pub.body.medicalRecords, undefined);
    assert.strictEqual(pub.body.rescuerLat, undefined);

    const auth = makeRes();
    await reportCtrl.getReportById({ params: { id: 'rep-1' }, user: { id: 'u-rep', role: 'USER' } }, auth);
    assert.strictEqual(auth.statusCode, 200);
    assert.strictEqual(auth.body.isRestrictedView, false);
    assert.ok(auth.body.rescuer);
  });

  await test('Report mutations reject unauthorized rescuers/partners with 403', async () => {
    const r1 = makeRes();
    await reportCtrl.updateReportStatus({ params: { id: 'rep-1' }, user: { id: 'other-res', role: 'RESCUER' }, body: { status: 'RESCUED' } }, r1);
    assert.strictEqual(r1.statusCode, 403);

    const r2 = makeRes();
    await reportCtrl.updateRescuerLocation({ params: { id: 'rep-1' }, user: { id: 'other-res', role: 'RESCUER' }, body: { lat: 28.6, lng: 77.2 } }, r2);
    assert.strictEqual(r2.statusCode, 403);

    const r3 = makeRes();
    await reportCtrl.updateRescuePhase({ params: { id: 'rep-1' }, user: { id: 'other-res', role: 'RESCUER' }, body: { phase: 'HEADING_TO_CLINIC' } }, r3);
    assert.strictEqual(r3.statusCode, 403);
  });

  await test('updateProfile blocks silent email change bypass and strips secrets', async () => {
    const blocked = makeRes();
    await authCtrl.updateProfile({ user: { id: 'u-email' }, body: { email: 'new@test.com' } }, blocked);
    assert.strictEqual(blocked.statusCode, 400);

    const ok = makeRes();
    await authCtrl.updateProfile({ user: { id: 'u-email' }, body: { name: 'Safe Name' } }, ok);
    assert.strictEqual(ok.statusCode, 200);
    assert.strictEqual(ok.body.user.password, undefined);
    assert.strictEqual(ok.body.user.refreshToken, undefined);
    assert.strictEqual(lastUserUpdateData.email, undefined);
  });

  if (savedPrisma) require.cache[prismaPath] = savedPrisma; else delete require.cache[prismaPath];

  console.log(`\nSummary: ${passed} passed, ${failed} failed`);
  process.exit(failed > 0 ? 1 : 0);
}

run();
