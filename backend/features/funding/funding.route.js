const express = require('express');
const router = express.Router();
const { verifyToken, optionalVerifyToken, allowRoles } = require('../auth/auth.middleware');
const { upload } = require('../../utils/cloudinary');
const { mockDonationLimiter, volunteerActionLimiter } = require('../../utils/rateLimiters');
const {
  createDonationOrder,
  handleRazorpayWebhook,
  createCampaign,
  getCampaigns,
  updateCampaign,
  deleteCampaign,
  getFundingHighlights,
  volunteerCampaign,
  cancelVolunteerCampaign,
  checkVolunteerStatus,
  mockDonateCampaign,
  notifyNearbyVolunteers,
  confirmVolunteerCampaign,
  getMyDonations,
  cancelSubscription,
  getHubs,
  splitDonate,
  confirmSplit,
  createHubSubscription,
  donateManual,
  updateCampaignProgress,
  cancelVolunteerCampaignEmail,
} = require('./funding.controller');

// ── Authenticated checkout routes ───────────────────────────────
router.post('/donate', verifyToken, createDonationOrder);
router.get('/my-donations', verifyToken, getMyDonations);
router.post('/subscriptions/:id/cancel', verifyToken, cancelSubscription);

// ── Smart Recommendation Hubs ──────────────────────────────────
router.get('/hubs/:category', getHubs);
router.post('/split-donate', verifyToken, splitDonate);
router.post('/confirm-split', verifyToken, confirmSplit);
router.post('/hubs/:category/subscribe', verifyToken, createHubSubscription);

// ── Campaign routes ───────────────────────────────
router.post('/campaigns', verifyToken, allowRoles('VET', 'NGO', 'ADMIN'), upload.single('bannerFile'), createCampaign);
router.get('/campaigns/highlights', optionalVerifyToken, getFundingHighlights);
router.get('/campaigns', optionalVerifyToken, getCampaigns);
router.patch('/campaigns/:id', verifyToken, allowRoles('VET', 'NGO', 'ADMIN'), updateCampaign);
router.delete('/campaigns/:id', verifyToken, allowRoles('VET', 'NGO', 'ADMIN'), deleteCampaign);
router.post('/campaigns/:id/donate-manual', verifyToken, mockDonationLimiter, donateManual);
router.put('/campaigns/:id/progress', verifyToken, allowRoles('VET', 'NGO', 'ADMIN'), updateCampaignProgress);

// ── Volunteering routes (General) ───────────────────────────────
router.post('/campaigns/volunteer', verifyToken, volunteerCampaign);
router.post('/campaigns/volunteer/cancel', verifyToken, cancelVolunteerCampaign);
router.get('/campaigns/volunteer/status', verifyToken, checkVolunteerStatus);

// ── Confirm/Decline volunteer via email (GET renders confirmation form; POST executes state change) ──
router.get('/campaigns/volunteer/confirm', volunteerActionLimiter, confirmVolunteerCampaign);
router.post('/campaigns/volunteer/confirm', volunteerActionLimiter, confirmVolunteerCampaign);
router.get('/campaigns/volunteer/cancel-email', volunteerActionLimiter, cancelVolunteerCampaignEmail);
router.post('/campaigns/volunteer/cancel-email', volunteerActionLimiter, cancelVolunteerCampaignEmail);

// ── Mock Donation Checkout (only active when PAYMENT_MODE=mock) ──
router.post('/campaigns/:id/donate-mock', verifyToken, mockDonationLimiter, mockDonateCampaign);

// ── Notify nearby volunteers ────────────────────────────────────
router.post('/campaigns/:id/notify', verifyToken, allowRoles('VET', 'NGO', 'ADMIN'), volunteerActionLimiter, notifyNearbyVolunteers);

// ── Razorpay webhook (public, standard JSON body) ───────────────
router.post('/webhook', handleRazorpayWebhook);

module.exports = router;
