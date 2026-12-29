
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const prisma = require('../../db/prisma');
const { sendEmail } = require('../../services/email.service');
const { uploadToCloudinary } = require('../../utils/cloudinary');
const { canManagePartnerResource, isAdmin } = require('../../utils/serializers');
const { escapeHtml } = require('../../utils/escapeHtml');
const { redis, isRedisReady } = require('../../db/redis');

const fundingService = require('./funding.service');

const MAX_MOCK_DONATION_AMOUNT = 100000;
const MOCK_LINK_PREFIX = 'MOCK_DEMO_';
const LEGACY_MOCK_PREFIX = 'mock-intent-';

/**
 * Resolve server-side payment mode.
 * Defaults to 'disabled' when unset. Live Razorpay operations remain blocked
 * until the pre-live security checklist (RAZORPAY_LIVE_CHECKLIST.md) is completed.
 */
function getPaymentMode() {
  const raw = String(process.env.PAYMENT_MODE || 'disabled').trim().toLowerCase();
  if (raw === 'mock') return 'mock';
  if (raw === 'live') return 'live';
  return 'disabled';
}

function rejectLivePaymentOperation(res, operation = 'Live payment operations') {
  const mode = getPaymentMode();
  if (mode === 'live') {
    return res.status(503).json({
      error: `${operation} are not enabled yet. Complete the Razorpay live security checklist before activating live mode.`,
      paymentMode: 'live_blocked',
    });
  }
  return res.status(503).json({
    error: `${operation} are currently disabled.`,
    paymentMode: mode,
  });
}

function isMockDonationRecord(donation) {
  const linkId = String(donation?.razorpayPaymentLinkId || '');
  return (
    donation?.status === 'SIMULATED_DEMO' ||
    linkId.startsWith(MOCK_LINK_PREFIX) ||
    linkId.startsWith(LEGACY_MOCK_PREFIX)
  );
}

/**
 * @desc Get eligible support requests for a specific hub
 * @route GET /api/funding/hubs/:category
 * @access Public
 */
const getHubs = async (req, res) => {
  try {
    const { category } = req.params;

    // Validate category
    const validCategories = ['FOOD', 'TREATMENT', 'SHELTER'];
    if (!validCategories.includes(category.toUpperCase())) {
      return res.status(400).json({ error: 'Invalid category' });
    }

    const campaigns = await prisma.campaign.findMany({
      where: {
        requestType: 'SUPPORT_REQUEST',
        category: category.toUpperCase(),
        status: { in: ['ACTIVE', 'ENDING_SOON'] },
        OR: [
          { deadline: null },
          { deadline: { gte: new Date() } }
        ]
      },
      include: {
        partner: true
      }
    });

    // Score and filter
    const scoredCampaigns = campaigns.map(c => {
      c.priorityScore = fundingService.calculatePriorityScore(c);
      return c;
    }).filter(c => c.priorityScore > 0);

    // Sort descending
    scoredCampaigns.sort((a, b) => b.priorityScore - a.priorityScore);

    res.json({ status: 'success', data: scoredCampaigns });
  } catch (error) {
    console.error('Error fetching hubs:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Generate recommended split
 * @route POST /api/funding/split-donate
 * @access Public
 */
const splitDonate = async (req, res) => {
  try {
    const { amount, category } = req.body;
    const numericAmount = Number(amount);

    if (!Number.isFinite(numericAmount) || numericAmount <= 0 || numericAmount > MAX_MOCK_DONATION_AMOUNT) {
      return res.status(400).json({ error: `Valid amount between 1 and ${MAX_MOCK_DONATION_AMOUNT} is required` });
    }
    const validCategories = ['FOOD', 'TREATMENT', 'SHELTER'];
    if (!category || !validCategories.includes(String(category).toUpperCase())) {
      return res.status(400).json({ error: 'Valid category (FOOD, TREATMENT, SHELTER) is required' });
    }

    const campaigns = await prisma.campaign.findMany({
      where: {
        requestType: 'SUPPORT_REQUEST',
        category: category.toUpperCase(),
        status: { in: ['ACTIVE', 'ENDING_SOON'] },
        OR: [
          { deadline: null },
          { deadline: { gte: new Date() } }
        ]
      },
      include: {
        partner: true
      }
    });

    const scoredCampaigns = campaigns.map(c => {
      c.priorityScore = fundingService.calculatePriorityScore(c);
      return c;
    });

    const splits = fundingService.generateSplitRecommendation(amount, scoredCampaigns);

    res.json({ status: 'success', data: splits });
  } catch (error) {
    console.error('Error calculating split:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Generate Razorpay order with transfers for split donations
 * @route POST /api/funding/confirm-split
 * @access Private (requires verifyToken)
 */
const confirmSplit = async (_req, res) => {
  return rejectLivePaymentOperation(res, 'Split Razorpay payment orders');
};

/**
 * @desc Generate Razorpay Subscription for a Hub (Autopay)
 * @route POST /api/funding/hubs/:category/subscribe
 * @access Private
 */
const createHubSubscription = async (_req, res) => {
  return rejectLivePaymentOperation(res, 'Recurring Razorpay subscriptions');
};

// In-memory registry for general volunteers pending cooldown
const pendingVolunteers = new Map(); // key: `${userId}-general`, value: { timeoutId, startTime }

/**
 * @desc  Create a Razorpay order for a one-time donation
 * @route POST /api/funding/donate
 * @access Private (requires verifyToken)
 */
const createDonationOrder = async (_req, res) => {
  return rejectLivePaymentOperation(res, 'Razorpay payment orders');
};

/**
 * @desc  Handle Razorpay webhook events (disabled until raw-body HMAC & idempotency are implemented)
 * @route POST /api/funding/webhook
 * @access Public — currently disabled
 */
const handleRazorpayWebhook = async (_req, res) => {
  return rejectLivePaymentOperation(res, 'Razorpay webhook processing');
};

/**
 * @desc Create a new campaign
 * @route POST /api/funding/campaigns
 * @access Private (Vet/Admin)
 */
const createCampaign = async (req, res) => {
  try {
    const { title, description, purpose, goalAmount, startDate, endDate, startTime, location, theme, image, banner, requestType } = req.body;
    const userId = req.user.id;
    const partnerId = req.user.partnerId || req.user.clinicId;

    if (!partnerId) {
      return res.status(403).json({ error: 'You must be associated with a partner to create a campaign' });
    }

    // Strict validation enforcing all fields are compulsory
    if (!title || !description || !purpose || !goalAmount || !startDate || !endDate || !startTime || !location || !theme) {
      return res.status(400).json({ error: 'All compulsory fields must be provided.' });
    }

    let finalBanner = banner;
    let finalImage = image;

    if (req.file) {
      const result = await uploadToCloudinary(req.file.buffer);
      finalBanner = result.secure_url;
      finalImage = result.secure_url; // Use banner for image thumbnail as well if uploaded
    }

    if (!finalBanner || !finalImage) {
      return res.status(400).json({ error: 'Banner image is required.' });
    }

    const campaign = await prisma.campaign.create({
      data: {
        title,
        description,
        purpose,
        goalAmount: parseFloat(goalAmount),
        startDate: startDate ? new Date(startDate) : null,
        deadline: endDate ? new Date(endDate) : null,
        startTime,
        location,
        theme,
        image: finalImage,
        banner: finalBanner,
        partnerId,
        createdBy: userId,
        status: 'ACTIVE',
        requestType: requestType || 'CAMPAIGN',
      },
    });

    res.status(201).json({ status: 'success', data: campaign });
  } catch (error) {
    console.error('Error creating campaign:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get campaigns for the current clinic
 * @route GET /api/funding/campaigns
 * @access Private (Vet/Admin)
 */
const getCampaigns = async (req, res) => {
  try {
    const { id, location, status } = req.query;
    const partnerId = req.query.partnerId || req.query.clinicId || req.user?.partnerId || req.user?.clinicId;

    const where = {};

    if (partnerId) {
      where.partnerId = partnerId;
    }
    if (id) {
      where.id = id;
    }
    if (location) {
      where.location = { contains: location, mode: 'insensitive' };
    }
    if (status) {
      where.status = status;
    } else if (!partnerId) {
      // If no partner filter is requested, default to public view showing only ACTIVE campaigns
      where.status = 'ACTIVE';
    }

    if (where.status === 'ACTIVE' || where.status === 'ENDING_SOON') {
      where.OR = [
        { deadline: null },
        { deadline: { gte: new Date() } }
      ];
    }

    const campaigns = await prisma.campaign.findMany({
      where,
      include: {
        partner: true,
        creator: {
          select: { name: true }
        },
        volunteers: {
          where: {
            status: 'CONFIRMED'
          },
          include: {
            user: {
              select: { name: true }
            }
          }
        },
        donations: {
          where: {
            status: { in: ['SELF_REPORTED', 'WEBHOOK_VERIFIED'] }
          },
          select: {
            id: true,
            status: true,
            createdAt: true,
            user: {
              select: { name: true }
            }
          },
          orderBy: { createdAt: 'desc' }
        }
      }
    });

    res.json({ status: 'success', data: campaigns });
  } catch (error) {
    console.error('Error fetching campaigns:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const updateCampaign = async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.campaign.findUnique({ where: { id } });
    if (!existing) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    if (!canManagePartnerResource(req.user, existing.partnerId)) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to update this campaign' });
    }

    // Explicit allowlist — blocks mass assignment of raisedAmount, partnerId, createdBy, etc.
    const {
      title,
      description,
      purpose,
      goalAmount,
      startDate,
      endDate,
      startTime,
      location,
      theme,
      image,
      banner,
      status,
    } = req.body;

    const data = {};
    if (title !== undefined) data.title = String(title);
    if (description !== undefined) data.description = String(description);
    if (purpose !== undefined) data.purpose = String(purpose);
    if (location !== undefined) data.location = String(location);
    if (theme !== undefined) data.theme = String(theme);
    if (startTime !== undefined) data.startTime = String(startTime);
    if (image !== undefined) data.image = image;
    if (banner !== undefined) data.banner = banner;

    if (goalAmount !== undefined) {
      const parsedGoal = Number(goalAmount);
      if (!Number.isFinite(parsedGoal) || parsedGoal <= 0) {
        return res.status(400).json({ error: 'goalAmount must be a positive number' });
      }
      data.goalAmount = parsedGoal;
    }
    if (startDate) {
      data.startDate = new Date(startDate);
    }
    if (endDate) {
      data.deadline = new Date(endDate);
    }

    const allowedStatuses = ['DRAFT', 'ACTIVE', 'PAUSED', 'ENDING_SOON', 'COMPLETED'];
    if (status !== undefined) {
      const mapped =
        status === 'APPROVED' ? 'ACTIVE' :
        status === 'PENDING' ? 'DRAFT' :
        status === 'REJECTED' ? 'PAUSED' : status;
      if (!allowedStatuses.includes(mapped)) {
        return res.status(400).json({ error: 'Invalid campaign status' });
      }
      data.status = mapped;
    }

    const updatedCampaign = await prisma.campaign.update({
      where: { id },
      data,
    });

    res.json({ status: 'success', data: updatedCampaign });
  } catch (error) {
    console.error('Error updating campaign:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const deleteCampaign = async (req, res) => {
  try {
    const { id } = req.params;

    const existing = await prisma.campaign.findUnique({
      where: { id },
      include: { _count: { select: { donations: true } } },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    if (!canManagePartnerResource(req.user, existing.partnerId)) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to delete this campaign' });
    }

    // Preserve historical donation records: archive instead of deleting when donations exist
    if (existing._count.donations > 0) {
      const archived = await prisma.campaign.update({
        where: { id },
        data: { status: 'PAUSED' },
      });
      return res.json({
        status: 'success',
        archived: true,
        message: 'Campaign has existing donations and was archived instead of deleted to preserve records.',
        data: archived,
      });
    }

    await prisma.campaignVolunteer.deleteMany({ where: { campaignId: id } });
    const deletedCampaign = await prisma.campaign.delete({
      where: { id },
    });

    res.json({ status: 'success', data: deletedCampaign });
  } catch (error) {
    console.error('Error deleting campaign:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const getFundingHighlights = async (req, res) => {
  try {
    // 1. Find the top contributor for the current calendar month
    const startOfMonth = new Date();
    startOfMonth.setDate(1);
    startOfMonth.setHours(0, 0, 0, 0);

    let topContributor = null;
    let maxContribution = 0;

    try {
      const donations = await prisma.donation.findMany({
        where: {
          status: 'WEBHOOK_VERIFIED',
          createdAt: {
            gte: startOfMonth
          }
        },
        include: {
          user: {
            select: {
              name: true,
              avatarUrl: true
            }
          }
        }
      });

      const contributionMap = {};
      const demoContributionMap = {};
      donations.forEach(d => {
        const targetMap = isMockDonationRecord(d) ? demoContributionMap : contributionMap;
        if (!targetMap[d.userId]) {
          targetMap[d.userId] = {
            name: d.user?.name || 'Anonymous User',
            avatar: d.user?.avatarUrl || null,
            totalAmount: 0,
            isSimulated: isMockDonationRecord(d),
          };
        }
        targetMap[d.userId].totalAmount += Number(d.grossAmount || 0);
      });

      for (const userId in contributionMap) {
        if (contributionMap[userId].totalAmount > maxContribution) {
          maxContribution = contributionMap[userId].totalAmount;
          topContributor = contributionMap[userId];
        }
      }
      // Fall back to clearly flagged simulated demo contributor only in mock mode
      if (!topContributor && getPaymentMode() === 'mock') {
        for (const userId in demoContributionMap) {
          if (demoContributionMap[userId].totalAmount > maxContribution) {
            maxContribution = demoContributionMap[userId].totalAmount;
            topContributor = demoContributionMap[userId];
          }
        }
      }
    } catch (dbErr) {
      console.warn("DB offline or error fetching donations highlights:", dbErr);
    }

    // 2. Find campaigns
    let featuredCampaign = null;
    let badgeText = "LATEST CAMPAIGN";

    try {
      const activeCampaigns = await prisma.campaign.findMany({
        where: {
          status: 'ACTIVE',
          OR: [
            { deadline: null },
            { deadline: { gte: new Date() } }
          ]
        },
        include: {
          creator: {
            select: {
              name: true
            }
          },
          partner: true
        }
      });

      if (activeCampaigns.length > 0) {
        // Find highest target campaign
        const highestTargetCampaign = [...activeCampaigns].sort((a, b) => b.goalAmount - a.goalAmount)[0];

        // Find least duration campaign (ending in the future)
        const leastDurationCampaign = [...activeCampaigns]
          .filter(c => c.deadline && new Date(c.deadline) > new Date())
          .sort((a, b) => new Date(a.deadline) - new Date(b.deadline))[0];

        // Preference: least duration first, else highest target
        if (leastDurationCampaign) {
          featuredCampaign = leastDurationCampaign;
          badgeText = "URGENT / ENDING SOON";
        } else if (highestTargetCampaign) {
          featuredCampaign = highestTargetCampaign;
          badgeText = "LARGEST GOAL";
        } else {
          featuredCampaign = activeCampaigns[0];
          badgeText = "LATEST CAMPAIGN";
        }
      }
    } catch (dbErr) {
      console.warn("DB offline or error fetching campaigns highlights:", dbErr);
    }

    res.json({
      status: 'success',
      data: {
        featuredCampaign,
        badgeText,
        topContributor: topContributor ? {
          name: topContributor.name,
          avatar: topContributor.avatar,
          totalAmount: maxContribution,
          isSimulated: Boolean(topContributor.isSimulated),
        } : null,
        paymentMode: getPaymentMode(),
      }
    });
  } catch (error) {
    console.error('Error fetching highlights:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Register/schedule user as a general volunteer with a 2-minute cooldown
 * @route POST /api/funding/campaigns/volunteer
 * @access Private (requires verifyToken)
 */const volunteerCampaign = async (req, res) => {
  try {
    const userId = req.user.id;
    const { lat, lng } = req.body;
    const key = `${userId}-general`;

    // 1. Check if already in DB (general volunteering)
    let existingVolunteer = null;
    try {
      existingVolunteer = await prisma.generalVolunteer.findUnique({
        where: { userId }
      });
    } catch (_err) {
      console.warn("DB offline, checking in-memory state only.");
    }

    if (existingVolunteer) {
      return res.status(400).json({ status: 'applied', error: 'You have already enrolled as a volunteer.' });
    }

    // 2. Check if already pending in memory
    if (pendingVolunteers.has(key)) {
      const record = pendingVolunteers.get(key);
      const remainingSeconds = Math.max(0, 120 - Math.floor((Date.now() - record.startTime) / 1000));
      return res.status(200).json({ status: 'pending', remainingSeconds, message: 'Volunteering is already scheduled.' });
    }

    const latNum = lat ? parseFloat(lat) : null;
    const lngNum = lng ? parseFloat(lng) : null;

    // 3. Schedule the DB insert in 2 minutes (120,000 ms)
    const timeoutId = setTimeout(async () => {
      try {
        await prisma.generalVolunteer.create({
          data: {
            userId,
            status: 'APPLIED',
            lat: latNum,
            lng: lngNum,
          }
        });
        console.log(`✅ General volunteer registered in DB for user ${userId} with coords (${latNum}, ${lngNum})`);
      } catch (err) {
        console.error(`❌ Error creating volunteer in DB for user ${userId}:`, err.message);
      } finally {
        pendingVolunteers.delete(key);
      }
    }, 120 * 1000);

    pendingVolunteers.set(key, {
      timeoutId,
      startTime: Date.now(),
      lat: latNum,
      lng: lngNum,
    });

    res.status(200).json({
      status: 'pending',
      remainingSeconds: 120,
      message: 'Volunteering scheduled. You have 2 minutes to cancel.'
    });
  } catch (error) {
    console.error('Error scheduling volunteer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Cancel scheduled volunteering or delete active volunteer record
 * @route POST /api/funding/campaigns/volunteer/cancel
 * @access Private (requires verifyToken)
 */
const cancelVolunteerCampaign = async (req, res) => {
  try {
    const userId = req.user.id;
    const key = `${userId}-general`;

    // 1. Check if pending in memory
    if (pendingVolunteers.has(key)) {
      const { timeoutId } = pendingVolunteers.get(key);
      clearTimeout(timeoutId);
      pendingVolunteers.delete(key);
      console.log(`🚫 Pending general volunteer cancelled for user ${userId}`);
      return res.status(200).json({ status: 'none', message: 'Pending volunteering registration cancelled.' });
    }

    // 2. If already in database, delete it
    try {
      const existingVolunteer = await prisma.generalVolunteer.findUnique({
        where: { userId }
      });

      if (existingVolunteer) {
        await prisma.generalVolunteer.delete({
          where: { userId }
        });
        console.log(`🗑️ General volunteer record deleted from DB for user ${userId}`);
        return res.status(200).json({ status: 'none', message: 'Volunteer registration removed.' });
      }
    } catch (dbError) {
      console.warn("DB offline, could not complete DB unenrollment:", dbError.message);
    }

    res.status(200).json({ status: 'none', message: 'No volunteer record found.' });
  } catch (error) {
    console.error('Error cancelling volunteer registration:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Check if user has volunteered or has a pending registration
 * @route GET /api/funding/campaigns/volunteer/status
 * @access Private (requires verifyToken)
 */
const checkVolunteerStatus = async (req, res) => {
  try {
    const userId = req.user.id;
    const key = `${userId}-general`;

    // 1. Check if pending in memory
    if (pendingVolunteers.has(key)) {
      const record = pendingVolunteers.get(key);
      const remainingSeconds = Math.max(0, 120 - Math.floor((Date.now() - record.startTime) / 1000));
      if (remainingSeconds > 0) {
        return res.status(200).json({ status: 'pending', remainingSeconds });
      } else {
        // If expired but callback hasn't run yet, act as applied
        return res.status(200).json({ status: 'applied' });
      }
    }

    // 2. Check if committed to DB
    try {
      const existing = await prisma.generalVolunteer.findUnique({
        where: { userId }
      });
      if (existing) {
        return res.status(200).json({ status: 'applied' });
      }
    } catch (err) {
      console.warn("DB offline, status checks fall back to none.", err.message);
    }

    res.status(200).json({ status: 'none' });
  } catch (error) {
    console.error('Error checking volunteering status:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Directly increment a campaign's raised amount (simulated checkout success)
 * @route POST /api/funding/campaigns/:id/donate-mock
 * @access Private (requires verifyToken)
 */
const mockDonateCampaign = async (req, res) => {
  try {
    if (getPaymentMode() !== 'mock') {
      return res.status(503).json({
        error: 'Demo donations are currently disabled.',
        paymentMode: getPaymentMode(),
      });
    }

    const { id } = req.params;
    const rawAmount = Number(req.body?.amount);
    const userId = req.user.id;

    if (!Number.isFinite(rawAmount) || rawAmount <= 0 || rawAmount > MAX_MOCK_DONATION_AMOUNT) {
      return res.status(400).json({
        error: `Amount must be a number between 1 and ${MAX_MOCK_DONATION_AMOUNT}.`,
      });
    }

    const amount = Math.round(rawAmount * 100) / 100;
    const mockRef = `${MOCK_LINK_PREFIX}${crypto.randomUUID()}`;
    const isGeneralCard = ['general-card-1', 'general-card-2', 'general-card-3'].includes(id);

    let campaign = null;
    if (isGeneralCard) {
      const fallbackCampaign = await prisma.campaign.findFirst({ select: { id: true, partnerId: true } });
      if (fallbackCampaign) {
        // Recorded with SELF_REPORTED + MOCK_DEMO_ prefix until SIMULATED_DEMO enum migration is approved
        await prisma.donation.create({
          data: {
            userId,
            partnerId: fallbackCampaign.partnerId,
            campaignId: fallbackCampaign.id,
            grossAmount: amount,
            razorpayPaymentLinkId: mockRef,
            razorpayPaymentId: null,
            status: 'SELF_REPORTED',
            platformFee: 0,
            platformFeePercentage: 0,
            netAmount: amount,
          },
        });
      }
    } else {
      const existingCampaign = await prisma.campaign.findUnique({ where: { id } });
      if (!existingCampaign) {
        return res.status(404).json({ error: 'Campaign not found.' });
      }

      const [updatedCampaign] = await prisma.$transaction([
        prisma.campaign.update({
          where: { id },
          data: { raisedAmount: { increment: amount } },
        }),
        prisma.donation.create({
          data: {
            userId,
            partnerId: existingCampaign.partnerId,
            campaignId: id,
            grossAmount: amount,
            razorpayPaymentLinkId: mockRef,
            razorpayPaymentId: null,
            status: 'SELF_REPORTED',
            platformFee: 0,
            platformFeePercentage: 0,
            netAmount: amount,
          },
        }),
      ]);
      campaign = updatedCampaign;
    }

    res.status(200).json({
      status: 'success',
      isSimulated: true,
      paymentMode: 'mock',
      message: 'Demo donation recorded (simulated — no real payment processed).',
      data: campaign,
    });
  } catch (error) {
    console.error('Error in mock donation endpoint:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

// Helper to compute distance (Haversine formula)
const getDistance = (lat1, lon1, lat2, lon2) => {
  const R = 6371; // Radius of the earth in km
  const dLat = (lat2 - lat1) * (Math.PI / 180);
  const dLon = (lon2 - lon1) * (Math.PI / 180);
  const a =
    Math.sin(dLat / 2) * Math.sin(dLat / 2) +
    Math.cos(lat1 * (Math.PI / 180)) * Math.cos(lat2 * (Math.PI / 180)) *
    Math.sin(dLon / 2) * Math.sin(dLon / 2)
    ;
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
  const d = R * c; // Distance in km
  return d;
};

const signVolunteerToken = ({ campaignId, userId, action }) => {
  return jwt.sign(
    { campaignId, userId, action, jti: crypto.randomBytes(16).toString('hex'), purpose: 'VOLUNTEER_ACTION' },
    process.env.JWT_SECRET,
    { expiresIn: '72h' }
  );
};

const verifyVolunteerToken = (token, expectedAction) => {
  const decoded = jwt.verify(token, process.env.JWT_SECRET);
  if (decoded.purpose !== 'VOLUNTEER_ACTION' || decoded.action !== expectedAction || !decoded.campaignId || !decoded.userId || !decoded.jti) {
    throw new Error('Invalid volunteer token');
  }
  return decoded;
};

/**
 * @desc Find and email general volunteers within 20km of the campaign's partner
 * @route POST /api/funding/campaigns/:id/notify
 * @access Private (Owning Partner Staff / Admin)
 */
const notifyNearbyVolunteers = async (req, res) => {
  try {
    const { id } = req.params;

    const campaign = await prisma.campaign.findUnique({
      where: { id },
      include: { partner: true }
    });

    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    if (!canManagePartnerResource(req.user, campaign.partnerId) && campaign.createdBy !== req.user.id) {
      return res.status(403).json({ error: 'Forbidden: Not authorized to notify volunteers for this campaign' });
    }

    const clinicLat = campaign.partner?.lat;
    const clinicLng = campaign.partner?.lng;

    const generalVolunteers = await prisma.generalVolunteer.findMany({
      include: {
        user: { select: { id: true, name: true, email: true } },
      }
    });

    let notifiedCount = 0;
    const radiusLimit = 20; // 20 km
    const baseUrl = `${req.protocol}://${req.get('host')}`;

    for (const volunteer of generalVolunteers) {
      let isWithinRadius = false;
      let calculatedDistance = null;

      if (clinicLat && clinicLng && volunteer.lat && volunteer.lng) {
        calculatedDistance = getDistance(clinicLat, clinicLng, volunteer.lat, volunteer.lng);
        if (calculatedDistance <= radiusLimit) isWithinRadius = true;
      } else {
        isWithinRadius = true;
      }

      if (isWithinRadius && volunteer.user?.email) {
        const confirmToken = signVolunteerToken({ campaignId: campaign.id, userId: volunteer.userId, action: 'confirm' });
        const cancelToken = signVolunteerToken({ campaignId: campaign.id, userId: volunteer.userId, action: 'decline' });
        const confirmUrl = `${baseUrl}/api/funding/campaigns/volunteer/confirm?token=${encodeURIComponent(confirmToken)}`;
        const cancelUrl = `${baseUrl}/api/funding/campaigns/volunteer/cancel-email?token=${encodeURIComponent(cancelToken)}`;

        const htmlContent = `
          <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #f0f0f0; border-radius: 8px;">
            <h2 style="color: #346c02; text-align: center;">Help Needed Near You!</h2>
            <p>Hello ${escapeHtml(volunteer.user.name)},</p>
            <p>A campaign in your local area, <strong>"${escapeHtml(campaign.title)}"</strong>, is looking for volunteer assistance.</p>
            <p style="background-color: #f9fbf7; padding: 15px; border-left: 4px solid #346c02; font-style: italic;">
              "${escapeHtml(campaign.description)}"
            </p>
            <p><strong>Campaign Location:</strong> ${escapeHtml(campaign.location || 'Local Clinic Area')}</p>
            ${calculatedDistance ? `<p><strong>Distance to you:</strong> ${calculatedDistance.toFixed(1)} km</p>` : ''}
            <div style="text-align: center; margin: 30px 0;">
              <a href="${confirmUrl}" style="background-color: #346c02; color: white; padding: 12px 25px; text-decoration: none; border-radius: 20px; font-weight: bold; display: inline-block; margin-right: 10px;">
                Yes, I want to Volunteer
              </a>
              <a href="${cancelUrl}" style="background-color: #d9534f; color: white; padding: 12px 25px; text-decoration: none; border-radius: 20px; font-weight: bold; display: inline-block;">
                No, I cannot
              </a>
            </div>
            <p>Thank you for supporting Furzo rescue efforts!</p>
            <hr style="border: 0; border-top: 1px solid #eeeeee; margin-top: 30px;" />
            <p style="font-size: 0.8rem; color: #999; text-align: center;">You received this email because you enrolled in Furzo's general volunteer list.</p>
          </div>
        `;

        sendEmail({
          to: volunteer.user.email,
          subject: `[Volunteer Callout] Help needed for: ${campaign.title}`,
          html: htmlContent
        }).catch(err => console.error('Error sending volunteer callout email:', err.message));

        notifiedCount++;
      }
    }

    // Do NOT return volunteer email addresses or PII in the API response
    res.status(200).json({
      status: 'success',
      message: `Successfully notified ${notifiedCount} volunteer(s).`,
      notifiedCount,
    });
  } catch (error) {
    console.error('Error sending volunteer callout notifications:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

async function handleVolunteerEmailAction(req, res, expectedAction) {
  const token = req.method === 'POST' ? req.body?.token : req.query?.token;
  if (!token) {
    return res.status(400).send('<h1>Invalid Link</h1><p>Missing verification token.</p>');
  }

  let decoded;
  try {
    decoded = verifyVolunteerToken(String(token), expectedAction);
  } catch {
    return res.status(400).send('<h1>Link Expired or Invalid</h1><p>Please request a new volunteer invitation link.</p>');
  }

  const { campaignId, userId, jti } = decoded;
  const campaign = await prisma.campaign.findUnique({ where: { id: campaignId }, select: { id: true, title: true } });
  if (!campaign) {
    return res.status(404).send('<h1>Not Found</h1><p>Campaign does not exist.</p>');
  }

  const isConfirm = expectedAction === 'confirm';
  const safeTitle = escapeHtml(campaign.title);

  // GET renders a confirmation button (POST) so email security scanners cannot trigger state changes
  if (req.method === 'GET') {
    const actionPath = isConfirm ? '/api/funding/campaigns/volunteer/confirm' : '/api/funding/campaigns/volunteer/cancel-email';
    const label = isConfirm ? 'Confirm Volunteering' : 'Decline Volunteering';
    const color = isConfirm ? '#346c02' : '#d9534f';
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head><title>${escapeHtml(label)}</title></head>
      <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background: #fdfdf9;">
        <div style="max-width: 500px; margin: 0 auto; background: #fff; padding: 40px; border-radius: 12px; border: 2px solid #eee;">
          <h1 style="color: ${color};">${escapeHtml(label)}</h1>
          <p>Click below to ${isConfirm ? 'confirm' : 'decline'} your participation for <strong>"${safeTitle}"</strong>.</p>
          <form method="POST" action="${actionPath}">
            <input type="hidden" name="token" value="${escapeHtml(token)}" />
            <button type="submit" style="background:${color}; color:#fff; border:none; padding:12px 28px; border-radius:20px; font-size:16px; cursor:pointer;">${escapeHtml(label)}</button>
          </form>
        </div>
      </body>
      </html>
    `);
  }

  // POST executes the single-use state change
  if (isRedisReady()) {
    const claimed = await redis.set(`vol:tok:${jti}`, '1', 'EX', 72 * 3600, 'NX');
    if (!claimed) {
      return res.status(409).send('<h1>Already Used</h1><p>This link has already been used.</p>');
    }
  }

  const existing = await prisma.campaignVolunteer.findUnique({
    where: { userId_campaignId: { userId, campaignId } }
  });
  if (existing) {
    return res.send(`
      <!DOCTYPE html>
      <html>
      <head><title>Response Already Recorded</title></head>
      <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background: #fdfdf9;">
        <div style="max-width: 500px; margin: 0 auto; background: #fff; padding: 40px; border-radius: 12px; border: 2px solid #ffd4b2;">
          <h1 style="color: #e65c00;">Response Already Recorded</h1>
          <p>Your status is already <strong>${escapeHtml(existing.status)}</strong>.</p>
        </div>
      </body>
      </html>
    `);
  }

  const statusVal = isConfirm ? 'CONFIRMED' : 'DECLINED';
  await prisma.campaignVolunteer.create({
    data: { userId, campaignId, status: statusVal }
  });

  const color = isConfirm ? '#346c02' : '#d9534f';
  return res.send(`
    <!DOCTYPE html>
    <html>
    <head><title>${isConfirm ? 'Volunteer Confirmation' : 'Response Recorded'}</title></head>
    <body style="font-family: Arial, sans-serif; text-align: center; padding: 50px; background: #fdfdf9;">
      <div style="max-width: 500px; margin: 0 auto; background: #fff; padding: 40px; border-radius: 12px; border: 2px solid ${color};">
        <h1 style="color: ${color};">${isConfirm ? 'Thank You!' : 'Response Recorded'}</h1>
        <p>Your volunteer response for <strong>"${safeTitle}"</strong> has been recorded as <strong>${escapeHtml(statusVal)}</strong>.</p>
      </div>
    </body>
    </html>
  `);
}

const confirmVolunteerCampaign = async (req, res) => {
  try {
    return await handleVolunteerEmailAction(req, res, 'confirm');
  } catch (error) {
    console.error('Error confirming campaign volunteering:', error.message);
    res.status(500).send('<h1>Server Error</h1><p>An unexpected error occurred.</p>');
  }
};

const cancelVolunteerCampaignEmail = async (req, res) => {
  try {
    return await handleVolunteerEmailAction(req, res, 'decline');
  } catch (error) {
    console.error('Error declining campaign volunteering:', error.message);
    res.status(500).send('<h1>Server Error</h1><p>An unexpected error occurred.</p>');
  }
};

/**
 * @desc Get logged-in user's donations and subscriptions
 * @route GET /api/funding/my-donations
 * @access Private
 */
const getMyDonations = async (req, res) => {
  try {
    const userId = req.user.id;
    const donations = await prisma.donation.findMany({
      where: { userId },
      include: {
        campaign: {
          select: { title: true }
        },
        partner: {
          select: { name: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    const subscriptions = await prisma.subscription.findMany({
      where: { userId },
      include: {
        partner: {
          select: { name: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json({ status: 'success', donations, subscriptions });
  } catch (error) {
    console.error('Error fetching user donations:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Cancel user subscription (sets status to CANCELLED)
 * @route POST /api/funding/subscriptions/:id/cancel
 * @access Private
 */
const cancelSubscription = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const sub = await prisma.subscription.findUnique({
      where: { id }
    });

    if (!sub) {
      return res.status(404).json({ error: 'Subscription not found' });
    }

    if (sub.userId !== userId) {
      return res.status(403).json({ error: 'Unauthorized to cancel this subscription' });
    }

    const updatedSub = await prisma.subscription.update({
      where: { id },
      data: { status: 'CANCELLED' }
    });

    res.json({ status: 'success', data: updatedSub });
  } catch (error) {
    console.error('Error cancelling subscription:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const donateManual = async (req, res) => {
  try {
    const { id } = req.params; // campaign id
    const userId = req.user.id;
    const { amount } = req.body;

    const campaign = await prisma.campaign.findUnique({ where: { id } });
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    // Anti-spam: max 1 manual donation per 24 hours per user per campaign
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const recentDonation = await prisma.donation.findFirst({
      where: {
        userId,
        campaignId: id,
        status: 'SELF_REPORTED',
        createdAt: { gte: twentyFourHoursAgo }
      }
    });

    if (recentDonation) {
      return res.status(429).json({ error: 'You can only self-report one donation per campaign every 24 hours to prevent spam.' });
    }

    const donation = await prisma.donation.create({
      data: {
        userId,
        partnerId: campaign.partnerId,
        campaignId: campaign.id,
        grossAmount: amount || 0,
        netAmount: amount || 0,
        platformFee: 0,
        platformFeePercentage: 0,
        status: 'SELF_REPORTED'
      }
    });

    res.status(201).json({ status: 'success', data: donation });
  } catch (error) {
    console.error('Error recording manual donation:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const updateCampaignProgress = async (req, res) => {
  try {
    const { id } = req.params;
    const { raisedAmount, newUpdate } = req.body;
    const userId = req.user.id;

    const campaign = await prisma.campaign.findUnique({ where: { id } });
    if (!campaign) {
      return res.status(404).json({ error: 'Campaign not found' });
    }

    // Authorize (campaign partner staff, creator, or admin)
    if (!canManagePartnerResource(req.user, campaign.partnerId) && campaign.createdBy !== userId) {
      return res.status(403).json({ error: 'Unauthorized to update this campaign progress' });
    }

    const dataToUpdate = {};
    // Only ADMIN can directly overwrite financial totals
    if (raisedAmount !== undefined && isAdmin(req.user)) {
      const parsed = Number(raisedAmount);
      if (!Number.isFinite(parsed) || parsed < 0) {
        return res.status(400).json({ error: 'raisedAmount must be a non-negative number' });
      }
      dataToUpdate.raisedAmount = parsed;
    }

    if (newUpdate) {
      dataToUpdate.progressUpdates = {
        push: newUpdate
      };
    }

    const updatedCampaign = await prisma.campaign.update({
      where: { id },
      data: dataToUpdate
    });

    res.json({ status: 'success', data: updatedCampaign });
  } catch (error) {
    console.error('Error updating campaign progress:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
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
};