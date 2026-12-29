const prisma = require('../../db/prisma');
const { sendEmail } = require('../../services/email.service');
const { generateToken } = require('../auth/auth.middleware');
const otpService = require('../../services/otp.service');
const { OTP_PURPOSES, OtpServiceError } = otpService;
const { escapeHtml } = require('../../utils/escapeHtml');

const handleOtpError = (err, res) => {
  if (err instanceof OtpServiceError) {
    if (err.meta && err.meta.retryAfterSeconds) {
      res.set('Retry-After', String(err.meta.retryAfterSeconds));
    }
    return res.status(err.statusCode).json({ error: err.message });
  }
  throw err;
};
/**
 * @desc Get all rescuers linked to the current vet's partner
 * @route GET /api/users/rescuers
 * @access Private (Vet/Admin)
 */
const getClinicRescuers = async (req, res) => {
  try {
    const userId = req.user.id;
    
    // Fetch the current user to get their partnerId
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { partnerId: true }
    });

    if (!currentUser || !currentUser.partnerId) {
      return res.status(400).json({ error: 'You are not associated with any partner' });
    }

    const rescuers = await prisma.user.findMany({
      where: {
        partnerId: currentUser.partnerId,
        role: 'RESCUER'
      },
      select: {
        id: true,
        name: true,
        email: true,
        contact: true,
        avatarUrl: true
      }
    });

    res.json(rescuers);
  } catch (error) {
    console.error('Error fetching rescuers:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Request OTP to add an existing user as a rescuer
 * @route POST /api/users/rescuers/request-add-otp
 * @access Private (Vet/Admin)
 */
const requestAddRescuerOtp = async (req, res) => {
  try {
    const { email } = req.body;
    const vetId = req.user.id;

    if (!email) {
      return res.status(400).json({ error: 'User email is required' });
    }

    const vetUser = await prisma.user.findUnique({
      where: { id: vetId },
      select: { partnerId: true, partner: true }
    });

    if (!vetUser || !vetUser.partnerId) {
      return res.status(400).json({ error: 'You are not associated with any partner' });
    }

    const userToPromote = await prisma.user.findUnique({
      where: { email }
    });

    if (!userToPromote) {
      return res.status(404).json({ error: 'User not found. Please ask them to register on StrayCare first.' });
    }

    if (userToPromote.role === 'RESCUER') {
      if (userToPromote.partnerId === vetUser.partnerId) {
        return res.status(400).json({ error: 'This user is already a rescuer in your team.' });
      } else if (userToPromote.partnerId) {
        return res.status(400).json({ error: 'This user is already a rescuer for another clinic.' });
      }
    }

    const normalizedEmail = otpService.normalizeIdentifier(userToPromote.email);
    const binding = `add-rescuer:${vetUser.partnerId}:${normalizedEmail}`;

    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.ADD_RESCUER,
        identifier: userToPromote.id,
        binding,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    const partnerName = vetUser.partner ? vetUser.partner.name : 'A clinic';
    const emailBody = `
      <h1>Rescuer Invitation</h1>
      <p>Hello ${escapeHtml(userToPromote.name || 'User')},</p>
      <p><strong>${escapeHtml(partnerName)}</strong> is attempting to add you to their rescuer team on StrayCare.</p>
      <p>Please share the following OTP with them to confirm your addition:</p>
      <h2 style="font-size: 24px; letter-spacing: 2px;">${otpData.otp}</h2>
      <p>This OTP is valid for 5 minutes.</p>
    `;

    let emailResult;
    try {
      emailResult = await sendEmail({
        to: email,
        subject: 'StrayCare - Rescuer Addition Verification',
        html: emailBody
      });
    } catch (sendErr) {
      emailResult = { success: false, error: sendErr.message || String(sendErr) };
    }

    if (!emailResult || !emailResult.success) {
      console.error(`❌ [OTP Error] Failed to send add-rescuer OTP email: ${emailResult?.error}`);
      if (otpService.isDefinitiveEmailFailure(emailResult)) {
        await otpService.rollbackOtp({
          purpose: OTP_PURPOSES.ADD_RESCUER,
          identifier: userToPromote.id,
          nonce: otpData.nonce,
        });
        return res.status(502).json({ error: 'Failed to send verification email. Please try again.' });
      }
    }

    res.json({ message: 'OTP sent to the user successfully.' });
  } catch (error) {
    console.error('Error requesting add rescuer OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


/**
 * @desc Add an existing user as a rescuer for the clinic
 * @route POST /api/users/rescuers/add
 * @access Private (Vet/Admin)
 */
const addRescuer = async (req, res) => {
  try {
    const { email, contact, otp } = req.body;
    const vetId = req.user.id;

    if (!email || !otp) {
      return res.status(400).json({ error: 'User email and OTP are required' });
    }

    // Get Vet's partnerId
    const vetUser = await prisma.user.findUnique({
      where: { id: vetId },
      select: { partnerId: true }
    });

    if (!vetUser || !vetUser.partnerId) {
      return res.status(400).json({ error: 'You are not associated with any partner' });
    }

    // Find the user to be promoted
    const userToPromote = await prisma.user.findUnique({
      where: { email }
    });

    if (!userToPromote) {
      return res.status(404).json({ error: 'User not found. Please ask them to register on StrayCare first.' });
    }

    if (userToPromote.role === 'RESCUER') {
      if (userToPromote.partnerId === vetUser.partnerId) {
        return res.status(400).json({ error: 'This user is already a rescuer in your team.' });
      } else if (userToPromote.partnerId) {
        return res.status(400).json({ error: 'This user is already a rescuer for another clinic.' });
      }
    }

    const normalizedEmail = otpService.normalizeIdentifier(userToPromote.email);
    const binding = `add-rescuer:${vetUser.partnerId}:${normalizedEmail}`;

    try {
      await otpService.verifyOtp({
        purpose: OTP_PURPOSES.ADD_RESCUER,
        identifier: userToPromote.id,
        otp,
        binding,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    // Update the user (never restore consumed OTP if DB update fails)
    let updatedUser;
    try {
      updatedUser = await prisma.user.update({
        where: { id: userToPromote.id },
        data: {
          role: 'RESCUER',
          partnerId: vetUser.partnerId,
          contact: contact || userToPromote.contact,
        },
        select: {
          id: true,
          name: true,
          email: true,
          contact: true
        }
      });
    } catch (dbErr) {
      console.error('Database error adding rescuer after OTP consumption:', dbErr);
      return res.status(500).json({
        error: 'Verification code was accepted, but we could not add the rescuer right now. Please request a new OTP and try again.'
      });
    }

    res.json({ message: 'Rescuer added successfully', rescuer: updatedUser });
  } catch (error) {
    console.error('Error adding rescuer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Remove a rescuer (demote back to USER)
 * @route POST /api/users/rescuers/remove/:id
 * @access Private (Vet/Admin)
 */
const removeRescuer = async (req, res) => {
  try {
    const rescuerId = req.params.id;
    const vetId = req.user.id;

    // Get Vet's partnerId
    const vetUser = await prisma.user.findUnique({
      where: { id: vetId },
      select: { partnerId: true }
    });

    if (!vetUser || !vetUser.partnerId) {
      return res.status(400).json({ error: 'You are not associated with any partner' });
    }

    // Find the rescuer and ensure they belong to this clinic
    const rescuer = await prisma.user.findUnique({
      where: { id: rescuerId }
    });

    if (!rescuer || rescuer.partnerId !== vetUser.partnerId) {
      return res.status(404).json({ error: 'Rescuer not found in your partner organization' });
    }

    // Demote the user
    await prisma.user.update({
      where: { id: rescuerId },
      data: {
        role: 'USER',
        partnerId: null
      }
    });

    res.json({ message: 'Rescuer removed successfully' });
  } catch (error) {
    console.error('Error removing rescuer:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Leave the rescuer role (demote self to USER)
 * @route POST /api/users/leave-rescuer-role
 * @access Private (RESCUER)
 */
const leaveRescuerRole = async (req, res) => {
  try {
    const rescuerId = req.user.id;

    // Demote the user
    const updatedUser = await prisma.user.update({
      where: { id: rescuerId },
      data: {
        role: 'USER',
        partnerId: null
      }
    });

    res.json({ message: 'You have left the rescuer role successfully', user: { role: updatedUser.role } });
  } catch (error) {
    console.error('Error leaving rescuer role:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


/**
 * @desc Get full profile details (including role-specific and partner details)
 * @route GET /api/users/profile
 * @access Private
 */
const getProfile = async (req, res) => {
  try {
    const userId = req.user.id;

    // Fetch user details
    const user = await prisma.user.findUnique({
      where: { id: userId },
      include: {
        partner: true,
      }
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    // Exclude password and tokens
    const { password: _, refreshToken: __, ...userProfile } = user;

    // Fetch additional role-specific stats
    let stats = {};
    let registrationDetails = null;

    if (user.role === 'VET' && user.partnerId) {
      // Vet specific stats
      const [totalRescues, successfulAdoptions, activeCampaigns, regDoc] = await Promise.all([
        prisma.animalReport.count({ where: { assignedPartnerId: user.partnerId } }),
        prisma.pet.count({ where: { partnerId: user.partnerId, status: 'ADOPTED' } }),
        prisma.campaign.count({ where: { partnerId: user.partnerId, status: 'ACTIVE' } }),
        prisma.petDocument.findFirst({
          where: { userId: user.id, type: 'REGISTRATION' }
        })
      ]);

      stats = { totalRescues, successfulAdoptions, activeCampaigns };

      if (regDoc && regDoc.fileData) {
        try {
          registrationDetails = JSON.parse(regDoc.fileData);
        } catch (_e) {
          registrationDetails = { registrationNumber: regDoc.fileData };
        }
      }
    } else if (user.role === 'NGO') {
      // NGO specific stats (e.g. campaigns created, reports created/assigned)
      const [totalRescues, activeCampaigns, regDoc] = await Promise.all([
        prisma.animalReport.count({ where: { reporterId: user.id } }), // reports created by them or assigned
        prisma.campaign.count({ where: { createdBy: user.id, status: 'ACTIVE' } }),
        prisma.petDocument.findFirst({
          where: { userId: user.id, type: 'REGISTRATION' }
        })
      ]);

      stats = { totalRescues, activeCampaigns };

      if (regDoc && regDoc.fileData) {
        try {
          registrationDetails = JSON.parse(regDoc.fileData);
        } catch (_e) {
          registrationDetails = { registrationNumber: regDoc.fileData };
        }
      }
    }

    res.json({
      user: userProfile,
      stats,
      registrationDetails
    });
  } catch (error) {
    console.error('Error fetching user profile:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Request OTP to upgrade role to RESCUER
 * @route POST /api/users/upgrade-rescuer/request-otp
 * @access Private (USER)
 */
const requestRescuerUpgradeOtp = async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.role !== 'USER') {
      return res.status(400).json({ error: 'Only USER role can request this upgrade' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(user.email);
    const binding = `rescuer-upgrade:${normalizedEmail}`;

    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.RESCUER_UPGRADE,
        identifier: user.id,
        binding,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    let emailResult;
    try {
      emailResult = await sendEmail({
        to: user.email,
        subject: 'Your OTP for Rescuer Upgrade - StrayCare',
        html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #f0f0f0; border-radius: 8px;">
          <h2 style="color: #c93b2b; text-align: center;">Rescuer Role Upgrade</h2>
          <p>Dear ${escapeHtml(user.name)},</p>
          <p>You have requested to upgrade your account to a <strong>RESCUER</strong>.</p>
          <p>Please use the following One-Time Password (OTP) to complete the verification process:</p>
          <div style="text-align: center; margin: 30px 0;">
            <span style="font-size: 32px; font-weight: bold; letter-spacing: 5px; color: #333; padding: 10px 20px; background-color: #f9f9f9; border-radius: 4px; border: 1px dashed #ccc;">${otpData.otp}</span>
          </div>
          <p>This OTP is valid for 10 minutes. Do not share this with anyone.</p>
          <hr style="border: none; border-top: 1px solid #eee; margin: 20px 0;"/>
          <p style="font-size: 0.85rem; color: #888; text-align: center;">Best regards,<br/>The StrayCare Team</p>
        </div>
      `
      });
    } catch (sendErr) {
      emailResult = { success: false, error: sendErr.message || String(sendErr) };
    }

    if (!emailResult || !emailResult.success) {
      console.error(`❌ [OTP Error] Failed to send rescuer upgrade OTP email: ${emailResult?.error}`);
      if (otpService.isDefinitiveEmailFailure(emailResult)) {
        await otpService.rollbackOtp({
          purpose: OTP_PURPOSES.RESCUER_UPGRADE,
          identifier: user.id,
          nonce: otpData.nonce,
        });
        return res.status(502).json({ error: 'Failed to send verification email. Please try again.' });
      }
    }

    res.json({ message: 'OTP sent to your email successfully' });
  } catch (error) {
    console.error('Error requesting rescuer upgrade OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Verify OTP and upgrade role to RESCUER
 * @route POST /api/users/upgrade-rescuer/verify-otp
 * @access Private (USER)
 */
const verifyRescuerUpgradeOtp = async (req, res) => {
  try {
    const userId = req.user.id;
    const { otp } = req.body;

    if (!otp) {
      return res.status(400).json({ error: 'OTP is required' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.role !== 'USER') {
      return res.status(400).json({ error: 'Only USER role can perform this upgrade' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(user.email);
    const binding = `rescuer-upgrade:${normalizedEmail}`;

    try {
      await otpService.verifyOtp({
        purpose: OTP_PURPOSES.RESCUER_UPGRADE,
        identifier: user.id,
        otp,
        binding,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    let updatedUser;
    try {
      updatedUser = await prisma.user.update({
        where: { id: userId },
        data: {
          role: 'RESCUER',
        }
      });
    } catch (dbErr) {
      console.error('Database error upgrading rescuer role after OTP consumption:', dbErr);
      return res.status(500).json({
        error: 'Verification code was accepted, but we could not upgrade your role right now. Please request a new OTP and try again.'
      });
    }

    // Generate new token with updated role
    const token = generateToken(updatedUser.id, updatedUser.role, updatedUser.email, updatedUser.partnerId);

    res.json({ 
      message: 'Role upgraded successfully',
      token,
      user: {
        id: updatedUser.id,
        name: updatedUser.name,
        email: updatedUser.email,
        role: updatedUser.role
      }
    });
  } catch (error) {
    console.error('Error verifying rescuer upgrade OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get current user's notification preferences
 * @route GET /api/users/notification-preferences
 * @access Private
 */
const getNotificationPreferences = async (req, res) => {
  try {
    const user = await prisma.user.findUnique({
      where: { id: req.user.id },
      select: {
        pushNotificationsEnabled: true,
        fcmToken: true,
      },
    });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    res.json({
      pushNotificationsEnabled: user.pushNotificationsEnabled !== false,
      hasToken: Boolean(user.fcmToken),
    });
  } catch (error) {
    console.error('Error fetching notification preferences:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update current user's notification preferences
 * @route PATCH /api/users/notification-preferences
 * @access Private
 */
const updateNotificationPreferences = async (req, res) => {
  try {
    const { pushNotificationsEnabled } = req.body;

    if (typeof pushNotificationsEnabled !== 'boolean') {
      return res.status(400).json({ error: 'pushNotificationsEnabled must be a boolean' });
    }

    const updated = await prisma.user.update({
      where: { id: req.user.id },
      data: pushNotificationsEnabled
        ? { pushNotificationsEnabled: true }
        : { pushNotificationsEnabled: false, fcmToken: null },
      select: {
        pushNotificationsEnabled: true,
        fcmToken: true,
      },
    });

    res.json({
      message: pushNotificationsEnabled
        ? 'Push notifications enabled'
        : 'Push notifications disabled',
      pushNotificationsEnabled: updated.pushNotificationsEnabled,
      hasToken: Boolean(updated.fcmToken),
    });
  } catch (error) {
    console.error('Error updating notification preferences:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Save or update the FCM token for a user
 * @route POST /api/users/fcm-token
 * @access Private
 */
const saveFcmToken = async (req, res) => {
  try {
    const userId = req.user.id;
    const rawToken = req.body?.fcmToken;
    const fcmToken = typeof rawToken === 'string' ? rawToken.trim() : '';

    if (!fcmToken || fcmToken.length > 4096) {
      return res.status(400).json({ error: 'Valid FCM Token is required' });
    }

    const existing = await prisma.user.findUnique({
      where: { id: userId },
      select: { fcmToken: true, pushNotificationsEnabled: true },
    });

    if (!existing) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (existing.pushNotificationsEnabled === false) {
      return res.status(403).json({
        error: 'Push notifications are disabled in your notification preferences',
        code: 'PUSH_NOTIFICATIONS_DISABLED',
      });
    }

    if (existing.fcmToken !== fcmToken) {
      await prisma.user.update({
        where: { id: userId },
        data: { fcmToken },
      });
    }

    res.json({ message: 'FCM Token saved successfully', alreadyRegistered: existing.fcmToken === fcmToken });
  } catch (error) {
    console.error('Error saving FCM token:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update or create independent rescuer location
 * @route POST /api/users/rescuer-location
 * @access Private
 */
const updateRescuerLocation = async (req, res) => {
  try {
    const userId = req.user.id;
    const { lat, lng } = req.body;
    
    if (lat === undefined || lng === undefined) {
      return res.status(400).json({ error: 'Latitude and longitude are required' });
    }

    const updated = await prisma.generalVolunteer.upsert({
      where: { userId },
      update: { lat: parseFloat(lat), lng: parseFloat(lng) },
      create: {
        userId,
        lat: parseFloat(lat),
        lng: parseFloat(lng),
        status: 'ACTIVE'
      }
    });

    res.json({ message: 'Location updated successfully', location: updated });
  } catch (error) {
    console.error('Error updating rescuer location:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  getClinicRescuers,
  requestAddRescuerOtp,
  addRescuer,
  removeRescuer,
  leaveRescuerRole,
  getProfile,
  requestRescuerUpgradeOtp,
  verifyRescuerUpgradeOtp,
  getNotificationPreferences,
  updateNotificationPreferences,
  saveFcmToken,
  updateRescuerLocation
};
