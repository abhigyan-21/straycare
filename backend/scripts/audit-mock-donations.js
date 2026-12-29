'use strict';

/**
 * READ-ONLY audit script to find legacy mock donations mistakenly recorded
 * as WEBHOOK_VERIFIED (e.g., razorpayPaymentLinkId starting with 'mock-intent-').
 * Never modifies any database records.
 */
require('dotenv').config({ path: require('path').resolve(__dirname, '../.env') });
const prisma = require('../db/prisma');

async function main() {
  try {
    const misclassified = await prisma.donation.findMany({
      where: {
        status: 'WEBHOOK_VERIFIED',
        OR: [
          { razorpayPaymentLinkId: { startsWith: 'mock-intent-' } },
          { razorpayPaymentLinkId: { startsWith: 'MOCK_DEMO_' } },
          { razorpayPaymentId: null },
        ],
      },
      select: {
        id: true,
        campaignId: true,
        grossAmount: true,
        razorpayPaymentLinkId: true,
        razorpayPaymentId: true,
        status: true,
        createdAt: true,
      },
      orderBy: { createdAt: 'desc' },
    });

    console.log(`Found ${misclassified.length} WEBHOOK_VERIFIED donation(s) matching mock/unverified criteria.`);
    if (misclassified.length > 0) {
      const total = misclassified.reduce((sum, d) => sum + Number(d.grossAmount || 0), 0);
      console.log(`Aggregate grossAmount: ${total}`);
      console.table(
        misclassified.map((d) => ({
          id: d.id,
          campaignId: d.campaignId,
          grossAmount: Number(d.grossAmount),
          linkPrefix: String(d.razorpayPaymentLinkId || '').slice(0, 12),
          hasPaymentId: Boolean(d.razorpayPaymentId),
          createdAt: d.createdAt.toISOString(),
        }))
      );
    }
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error('Audit script failed:', err.message);
  process.exit(1);
});
