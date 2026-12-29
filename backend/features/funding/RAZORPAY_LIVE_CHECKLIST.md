# Razorpay Live Payment Activation Checklist

> Live Razorpay payments, webhooks, subscriptions, and Route transfers are **intentionally disabled** in Phase 1 (`PAYMENT_MODE` defaults to `disabled`, and `PAYMENT_MODE=live` is blocked until every item below is implemented and verified).

Before enabling live Razorpay payments:

1. **Raw-body webhook verification:** Mount `express.raw({ type: 'application/json' })` specifically on `POST /api/funding/webhook` before `express.json()`.
2. **Timing-safe HMAC signature check:** Compute `HMAC-SHA256(RAZORPAY_WEBHOOK_SECRET, rawBody)` and compare with `x-razorpay-signature` using `crypto.timingSafeEqual`.
3. **Server-side amount & currency verification:** Compare `payload.order.entity.amount` (paise) against the sum of stored `INITIATED` `Donation.grossAmount` records and verify `currency === 'INR'`.
4. **Webhook idempotency:**
   - Gate `order.paid` fulfillment inside a transaction using `updateMany` with `where: { razorpayPaymentLinkId: orderId, status: 'INITIATED' }` and increment `campaign.raisedAmount` **only** if `count > 0`.
   - Store unique `razorpayPaymentId` / Razorpay event IDs for `subscription.charged` so replays cannot trigger duplicate `razorpay.payments.transfer(...)` calls.
5. **Server-side split validation:** Recompute or strictly validate split amounts from authoritative DB records (`> 0`, finite, matching `totalAmount`, matching `campaign.partnerId`).
6. **Subscription partner linkage:** Make `Subscription.partnerId` nullable (or use a real verified platform `Partner` record) instead of `'SYSTEM'`.
7. **Mock isolation:** Confirm `SIMULATED_DEMO` / `MOCK_DEMO_` records are strictly excluded from all real financial aggregates and payouts.
8. **End-to-end test in Razorpay Test Mode** before switching to live keys.
