const crypto = require('crypto');
const prisma = require('../../db/prisma');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { sendEmail } = require('../../services/email.service');
const otpService = require('../../services/otp.service');
const { OTP_PURPOSES, OtpServiceError } = otpService;
const { sanitizeUser } = require('../../utils/serializers');

const hashRefreshToken = (token) =>
  crypto.createHash('sha256').update(String(token)).digest('hex');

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
 * @desc Register a new user
 * @route POST /api/auth/register
 * @access Public
 */
const register = async (req, res) => {
  try {
    const { name, email, phone, password } = req.body;

    if (!name || !email || !phone || !password) {
      return res.status(400).json({ error: 'Name, email, phone, and password are required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const passwordStrengthRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/;
    if (!passwordStrengthRegex.test(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long, contain an uppercase letter, a lowercase letter, a digit, and a special character' });
    }

    const existingUserByEmail = await prisma.user.findUnique({ where: { email } });
    if (existingUserByEmail) {
      if (existingUserByEmail.isEmailVerified) {
        return res.status(400).json({ error: 'Email is already in use' });
      } else {
        try {
          await prisma.user.delete({ where: { id: existingUserByEmail.id } });
        } catch (error) {
          console.error('Error deleting unverified user by email:', error);
          return res.status(400).json({ error: 'Email is already in use' });
        }
      }
    }

    const existingUserByPhone = await prisma.user.findUnique({ where: { phone } });
    if (existingUserByPhone) {
      if (existingUserByPhone.isEmailVerified) {
        return res.status(400).json({ error: 'Phone number is already in use' });
      } else {
        try {
          await prisma.user.delete({ where: { id: existingUserByPhone.id } });
        } catch (error) {
          console.error('Error deleting unverified user by phone:', error);
          return res.status(400).json({ error: 'Phone number is already in use' });
        }
      }
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    const user = await prisma.user.create({
      data: {
        name,
        email,
        phone,
        password: hashedPassword,
        isPhoneVerified: true
      }
    });

    const normalizedEmail = otpService.normalizeIdentifier(user.email);
    const binding = `email-verify:${normalizedEmail}`;

    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.EMAIL_VERIFICATION,
        identifier: user.id,
        binding,
      });
    } catch (otpErr) {
      if (otpErr instanceof OtpServiceError) {
        return handleOtpError(otpErr, res);
      }
      throw otpErr;
    }

    // Send verification email in the background; roll back OTP only on definitive failure
    sendEmail({
      to: user.email,
      subject: 'Verify your Furzo Account',
      html: `
  <div style="margin:0; padding:20px; background-color:#f4f7f2; font-family:Arial, sans-serif;">
    <div style="max-width:600px; margin:0 auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #d8eecf;">

      <!-- Header -->
      <div style="background:#346c02; padding:30px; text-align:center;">
        <h1 style="margin:0; color:#ffffff; font-size:32px;">
          Furzo
        </h1>
        <p style="margin:8px 0 0; color:#d9f8d0; font-size:14px;">
          Verify Your Email Address
        </p>
      </div>

      <!-- Content -->
      <div style="padding:40px 30px; color:#333333;">
        <h2 style="margin-top:0; color:#346c02;">
          Email Verification Code
        </h2>

        <p style="font-size:16px; line-height:1.6;">
          Thank you for joining Furzo. Use the OTP below to verify your email address and complete your account setup.
        </p>

        <div style="text-align:center; margin:35px 0;">
          <div style="
            display:inline-block;
            background:#f2ffe9;
            border:2px dashed #346c02;
            border-radius:10px;
            padding:18px 35px;
            font-size:32px;
            font-weight:bold;
            letter-spacing:8px;
            color:#346c02;">
            ${otpData.otp}
          </div>
        </div>

        <p style="font-size:15px; line-height:1.6;">
          This verification code is valid for <strong>5 minutes</strong>.
        </p>

        <p style="font-size:15px; line-height:1.6;">
          If you did not request this code, please ignore this email. No further action is required.
        </p>
      </div>

      <!-- Footer -->
      <div style="background:#f8faf7; padding:20px 30px; border-top:1px solid #e5e5e5;">
        <p style="margin:0; font-size:13px; color:#666666;">
          This is an automated email from Furzo. Please do not reply to this message.
        </p>

        <p style="margin-top:10px; font-size:13px; color:#666666;">
          Thank you for helping create a safer world for stray animals.
        </p>

        <p style="margin-top:10px; font-size:12px; color:#999999;">
          © 2026 Furzo. All rights reserved.
        </p>
        </div>

      </div>
   </div>
  `
    })
      .then(async (result) => {
        if (result.success) {
          console.log('✅ [OTP Success] Registration verification email sent.');
        } else {
          console.error(`❌ [OTP Error] Failed to send registration email: ${result.error}`);
          if (otpService.isDefinitiveEmailFailure(result)) {
            await otpService.rollbackOtp({
              purpose: OTP_PURPOSES.EMAIL_VERIFICATION,
              identifier: user.id,
              nonce: otpData.nonce,
            });
          }
        }
      })
      .catch(err => console.error(`❌ [OTP Error] Exception sending registration email: ${err.message}`));

    // Exclude password and legacy OTP columns from response
    const { password: _, emailOtp: _1, emailOtpExpiry: _2, phoneOtp: _3, phoneOtpExpiry: _4, ...userWithoutPassword } = user;

    res.status(201).json(userWithoutPassword);
  } catch (error) {
    console.error('Error during registration:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Send OTP for Partner Registration email verification
 * @route POST /api/auth/send-registration-otp
 * @access Public
 */
const sendRegistrationOtp = async (req, res) => {
  try {
    const { email } = req.body;
    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(email);

    // Check if email is already in use
    const existingUser = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existingUser) {
      return res.status(400).json({ error: 'Email is already in use' });
    }

    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
        identifier: normalizedEmail,
        binding: 'partner-register',
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    // Send verification email; roll back OTP only on definitive delivery failure
    let emailResult;
    try {
      emailResult = await sendEmail({
        to: normalizedEmail,
        subject: 'Verify your email for StrayCare Partner Registration',
        html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #f0f0f0; border-radius: 8px;">
          <h2 style="color: #346c02; text-align: center;">Partner Registration Email Verification</h2>
          <p>Thank you for starting your partner registration with StrayCare.</p>
          <p>Please use the following 6-digit OTP code to verify your email address:</p>
          <div style="text-align: center; margin: 30px 0;">
            <span style="font-size: 2.5rem; font-weight: bold; letter-spacing: 5px; color: #346c02;">${otpData.otp}</span>
          </div>
          <p style="font-size: 0.9rem; color: #666; text-align: center;">This code is valid for 5 minutes.</p>
        </div>
      `
      });
    } catch (sendErr) {
      emailResult = { success: false, error: sendErr.message || String(sendErr) };
    }

    if (!emailResult || !emailResult.success) {
      console.error(`❌ [OTP Error] Failed to send partner registration OTP email: ${emailResult?.error}`);
      if (otpService.isDefinitiveEmailFailure(emailResult)) {
        await otpService.rollbackOtp({
          purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
          identifier: normalizedEmail,
          nonce: otpData.nonce,
        });
        return res.status(502).json({ error: 'Failed to send verification email. Please try again.' });
      }
      // Ambiguous timeout: do NOT roll back OTP or cooldown
    } else {
      console.log('✅ [OTP Success] Partner registration OTP email sent.');
    }

    // Return an opaque, OTP-free session token for frontend backward compatibility
    const verificationToken = crypto.randomBytes(16).toString('hex');

    res.status(200).json({
      verificationToken,
      message: 'Verification OTP sent to your email.',
      cooldownSeconds: otpData.cooldownSeconds,
    });
  } catch (error) {
    console.error('Error sending registration OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Verify OTP for Partner Registration email verification
 * @route POST /api/auth/verify-registration-otp
 * @access Public
 */
const verifyRegistrationOtp = async (req, res) => {
  try {
    const { email, otp } = req.body;
    if (!email || !otp) {
      return res.status(400).json({ error: 'Email and OTP are required' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(email);

    try {
      await otpService.verifyOtp({
        purpose: OTP_PURPOSES.PARTNER_REGISTRATION,
        identifier: normalizedEmail,
        otp,
        binding: 'partner-register',
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    // Generate a single-use, Redis-backed registerToken containing no OTP
    let tokenData;
    try {
      tokenData = await otpService.issuePartnerRegistrationToken(normalizedEmail);
    } catch (tokErr) {
      return handleOtpError(tokErr, res);
    }

    res.status(200).json({ success: true, registerToken: tokenData.registerToken });
  } catch (error) {
    console.error('Error verifying registration OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Register a new partner (NGO / Vet Clinic / Hospital)
 * @route POST /api/auth/register-partner
 * @access Public
 */
const registerPartner = async (req, res) => {
  try {
    const { organizationName, organizationType, email, phone, registrationNumber, address, city, state, password, registerToken, razorpayId, lat, lng, upiId, upiQrCode } = req.body;

    if (!organizationName || !organizationType || !email || !phone || !registrationNumber || !address || !password || !upiId || !upiQrCode) {
      return res.status(400).json({ error: 'All required fields must be provided, including UPI details' });
    }

    if (!registerToken) {
      return res.status(400).json({ error: 'Email verification is required before registration.' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const phoneRegex = /^\d{10}$/;
    if (!phoneRegex.test(phone)) {
      return res.status(400).json({ error: 'Phone number must be exactly 10 digits' });
    }

    const passwordStrengthRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/;
    if (!passwordStrengthRegex.test(password)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long, contain an uppercase letter, a lowercase letter, a digit, and a special character' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(email);

    const existingUserByEmail = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (existingUserByEmail) {
      return res.status(400).json({ error: 'Email is already in use' });
    }

    const existingUserByPhone = await prisma.user.findUnique({ where: { phone } });
    if (existingUserByPhone) {
      return res.status(400).json({ error: 'Phone number is already in use' });
    }

    // Validate binding and atomically consume the single-use registration token before DB writes
    try {
      await otpService.consumePartnerRegistrationToken(normalizedEmail, registerToken);
    } catch (tokErr) {
      return handleOtpError(tokErr, res);
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    // Determine role: NGO or VET
    const dbRole = organizationType === 'ngo' ? 'NGO' : 'VET';

    // If role is VET or NGO, we also create a Partner record
    let partnerId = null;
    if (dbRole === 'VET' || dbRole === 'NGO') {
      const partner = await prisma.partner.create({
        data: {
          name: organizationName,
          address: address,
          phone,
          verificationStatus: 'PENDING',
          partnerType: dbRole === 'NGO' ? 'NGO' : 'VET',
          razorpayAccountId: razorpayId || null,
          upiId,
          upiQrCode,
          lat: lat ? parseFloat(lat) : null,
          lng: lng ? parseFloat(lng) : null,
          city: city || null,
          state: state || null
        }
      });
      partnerId = partner.id;
    }

    // Create User record
    const user = await prisma.user.create({
      data: {
        name: organizationName,
        email,
        phone,
        password: hashedPassword,
        role: dbRole,
        status: 'Pending',
        isEmailVerified: true, // Auto verify email since it is reviewed by administrator
        partnerId: partnerId,
        contact: phone
      }
    });

    // Create PetDocument storing the registration number and address details
    await prisma.petDocument.create({
      data: {
        userId: user.id,
        name: `Registration Certificate - ${organizationName}`,
        type: 'REGISTRATION',
        fileData: JSON.stringify({
          organizationName,
          organizationType,
          registrationNumber,
          address,
          email,
          phone,
          lat: lat ? parseFloat(lat) : null,
          lng: lng ? parseFloat(lng) : null
        })
      }
    });

    // Exclude password and other fields from the response
    const { password: _, refreshToken: __, ...userWithoutPassword } = user;
    res.status(201).json(userWithoutPassword);
  } catch (error) {
    console.error('Error during partner registration:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Authenticate user and get tokens
 * @route POST /api/auth/login
 * @access Public
 */
const login = async (req, res) => {
  try {
    const { email, password } = req.body;

    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required' });
    }

    const user = await prisma.user.findUnique({ where: { email } });
    if (!user) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    if (user.status === 'Suspended') {
      return res.status(403).json({ error: 'Your account has been suspended. Please contact support.' });
    }
    if (user.status === 'Pending') {
      return res.status(403).json({ error: 'Your account is pending administrator approval.' });
    }

    const isValidPassword = await bcrypt.compare(password, user.password);
    if (!isValidPassword) {
      return res.status(401).json({ error: 'Invalid credentials' });
    }

    const token = jwt.sign(
      { id: user.id, role: user.role, email: user.email, partnerId: user.partnerId, clinicId: user.partnerId },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    const refreshToken = jwt.sign(
      { id: user.id },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );

    await prisma.user.update({
      where: { id: user.id },
      data: { refreshToken: hashRefreshToken(refreshToken) }
    });

    res.json({ token, refreshToken, user: sanitizeUser(user) });
  } catch (error) {
    console.error('Error during login:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Refresh access token
 * @route POST /api/auth/refresh
 * @access Public
 */
const refresh = async (req, res) => {
  try {
    const { refreshToken } = req.body;
    if (!refreshToken) {
      return res.status(400).json({ error: 'Refresh token required' });
    }

    const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
    const incomingHash = hashRefreshToken(refreshToken);

    const user = await prisma.user.findUnique({ where: { id: decoded.id } });
    if (!user || (user.refreshToken !== incomingHash && user.refreshToken !== refreshToken)) {
      return res.status(403).json({ error: 'Invalid refresh token' });
    }

    if (user.status !== 'Active') {
      return res.status(403).json({ error: 'Forbidden: Account is not active' });
    }

    // Rotate refresh token atomically (compare-and-swap on previous stored value prevents replay)
    const newRefreshToken = jwt.sign(
      { id: user.id, jti: crypto.randomBytes(16).toString('hex') },
      process.env.JWT_REFRESH_SECRET,
      { expiresIn: '7d' }
    );
    const newHash = hashRefreshToken(newRefreshToken);

    const rotated = await prisma.user.updateMany({
      where: { id: user.id, refreshToken: user.refreshToken },
      data: { refreshToken: newHash },
    });
    if (rotated.count === 0) {
      return res.status(403).json({ error: 'Forbidden: Refresh token already rotated' });
    }

    const token = jwt.sign(
      { id: user.id, role: user.role, email: user.email, partnerId: user.partnerId, clinicId: user.partnerId },
      process.env.JWT_SECRET,
      { expiresIn: '15m' }
    );

    res.json({ token, refreshToken: newRefreshToken });
  } catch (error) {
    console.error('Error during token refresh:', error.message);
    res.status(403).json({ error: 'Forbidden: Invalid or expired refresh token' });
  }
};

/**
 * @desc Log out and revoke stored refresh token server-side
 * @route POST /api/auth/logout
 * @access Public (uses refreshToken if provided)
 */
const logout = async (req, res) => {
  try {
    const { refreshToken } = req.body || {};
    if (refreshToken) {
      try {
        const decoded = jwt.verify(refreshToken, process.env.JWT_REFRESH_SECRET);
        const tokenHash = hashRefreshToken(refreshToken);
        await prisma.user.updateMany({
          where: {
            id: decoded.id,
            OR: [{ refreshToken: tokenHash }, { refreshToken }],
          },
          data: { refreshToken: null },
        });
      } catch {
        // Token invalid/expired — still respond 200 so client clears local session cleanly
      }
    }
    res.status(200).json({ status: 'success', message: 'Logged out successfully.' });
  } catch (error) {
    console.error('Error during logout:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const verifyEmail = async (req, res) => {
  try {
    const { otp } = req.body;
    const userId = req.user.id;

    if (!otp) {
      return res.status(400).json({ error: 'OTP code is required' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });

    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({ error: 'Email is already verified' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(user.email);
    try {
      await otpService.verifyOtp({
        purpose: OTP_PURPOSES.EMAIL_VERIFICATION,
        identifier: user.id,
        otp,
        binding: `email-verify:${normalizedEmail}`,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    try {
      await prisma.user.update({
        where: { id: userId },
        data: {
          isEmailVerified: true,
        }
      });
    } catch (dbErr) {
      console.error('Database error completing email verification after OTP consumption:', dbErr);
      return res.status(500).json({
        error: 'Verification code was accepted, but we could not update your account right now. Please request a new code and try again.'
      });
    }

    console.log('✅ [OTP Success] Email verified successfully.');

    res.status(200).json({ status: 'success', message: 'Email address verified successfully!' });
  } catch (error) {
    console.error('Error verifying email OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


const requestEmailOtp = async (req, res) => {
  try {
    const userId = req.user.id;

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    if (user.isEmailVerified) {
      return res.status(400).json({ error: 'Email is already verified' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(user.email);
    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.EMAIL_VERIFICATION,
        identifier: user.id,
        binding: `email-verify:${normalizedEmail}`,
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    let emailResult;
    try {
      emailResult = await sendEmail({
        to: user.email,
        subject: 'Email Verification OTP',
        html: `
  <div style="margin:0; padding:20px; background-color:#f4f7f2; font-family:Arial, sans-serif;">
    <div style="max-width:600px; margin:0 auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #d8eecf;">

      <!-- Header -->
      <div style="background:#346c02; padding:30px; text-align:center;">
        <h1 style="margin:0; color:#ffffff; font-size:32px;">
          Furzo
        </h1>
        <p style="margin:8px 0 0; color:#d9f8d0; font-size:14px;">
          Verify Your Email Address
        </p>
      </div>

      <!-- Content -->
      <div style="padding:40px 30px; color:#333333;">
        <h2 style="margin-top:0; color:#346c02;">
          Email Verification Code
        </h2>

        <p style="font-size:16px; line-height:1.6;">
          Thank you for joining Furzo. Use the OTP below to verify your email address and complete your account setup.
        </p>

        <div style="text-align:center; margin:35px 0;">
          <div style="
            display:inline-block;
            background:#f2ffe9;
            border:2px dashed #346c02;
            border-radius:10px;
            padding:18px 35px;
            font-size:32px;
            font-weight:bold;
            letter-spacing:8px;
            color:#346c02;">
            ${otpData.otp}
          </div>
        </div>

        <p style="font-size:15px; line-height:1.6;">
          This verification code is valid for <strong>5 minutes</strong>.
        </p>

        <p style="font-size:15px; line-height:1.6;">
          If you did not request this code, please ignore this email. No further action is required.
        </p>
      </div>

      <!-- Footer -->
      <div style="background:#f8faf7; padding:20px 30px; border-top:1px solid #e5e5e5;">
        <p style="margin:0; font-size:13px; color:#666666;">
          This is an automated email from Furzo. Please do not reply to this message.
        </p>

        <p style="margin-top:10px; font-size:13px; color:#666666;">
          Thank you for helping create a safer world for stray animals.
        </p>

        <p style="margin-top:10px; font-size:12px; color:#999999;">
          © 2026 Furzo. All rights reserved.
        </p>
        </div>

      </div>
   </div>
  `
      });
    } catch (sendErr) {
      emailResult = { success: false, error: sendErr.message || String(sendErr) };
    }

    if (!emailResult || !emailResult.success) {
      console.error(`❌ [OTP Error] Failed to send verification email: ${emailResult?.error}`);
      if (otpService.isDefinitiveEmailFailure(emailResult)) {
        await otpService.rollbackOtp({
          purpose: OTP_PURPOSES.EMAIL_VERIFICATION,
          identifier: user.id,
          nonce: otpData.nonce,
        });
        return res.status(502).json({ error: 'Failed to send verification email. Please try again.' });
      }
    } else {
      console.log('✅ [OTP Success] Verification email sent.');
    }

    res.status(200).json({ status: 'success', message: 'New email verification OTP code sent successfully!' });
  } catch (error) {
    console.error('Error resending email OTP:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};


const updateProfile = async (req, res) => {
  try {
    const userId = req.user.id;
    const { name, email, phone, avatarUrl, clinicLat, clinicLng, upiId, upiQrCode, razorpayId, address, city, state } = req.body;

    if (!name && !email && !phone && avatarUrl === undefined && clinicLat === undefined && clinicLng === undefined && upiId === undefined && upiQrCode === undefined && razorpayId === undefined && address === undefined && city === undefined && state === undefined) {
      return res.status(400).json({ error: 'At least one field is required to update.' });
    }

    // Validate email if provided
    if (email) {
      const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
      if (!emailRegex.test(email)) {
        return res.status(400).json({ error: 'Invalid email format' });
      }
      const existingUserByEmail = await prisma.user.findUnique({ where: { email } });
      if (existingUserByEmail && existingUserByEmail.id !== userId) {
        return res.status(400).json({ error: 'Email is already in use' });
      }
    }

    // Validate phone/contact if provided
    if (phone) {
      if (phone.length < 10) {
        return res.status(400).json({ error: 'Phone number must be at least 10 digits' });
      }
      const existingUserByPhone = await prisma.user.findUnique({ where: { phone } });
      if (existingUserByPhone && existingUserByPhone.id !== userId) {
        return res.status(400).json({ error: 'Phone number is already in use' });
      }
    }

    // Update clinic/center coordinates if user is VET or NGO
    const currentUser = await prisma.user.findUnique({
      where: { id: userId },
      select: { role: true, partnerId: true, email: true }
    });

    // Prevent silently replacing a verified email without re-verification
    if (email && otpService.normalizeIdentifier(email) !== otpService.normalizeIdentifier(currentUser?.email || '')) {
      return res.status(400).json({
        error: 'Changing your email address requires verifying the new address first.',
      });
    }

    if (currentUser && (currentUser.role === 'VET' || currentUser.role === 'NGO') && currentUser.partnerId) {
      if (address !== undefined || clinicLat !== undefined || clinicLng !== undefined || upiId !== undefined || upiQrCode !== undefined || razorpayId !== undefined || city !== undefined || state !== undefined) {
        await prisma.partner.update({
          where: { id: currentUser.partnerId },
          data: {
            ...(address !== undefined && { address: address || null }),
            ...(city !== undefined && { city: city || null }),
            ...(state !== undefined && { state: state || null }),
            ...(clinicLat !== undefined && { lat: clinicLat !== null ? parseFloat(clinicLat) : null }),
            ...(clinicLng !== undefined && { lng: clinicLng !== null ? parseFloat(clinicLng) : null }),
            ...(upiId !== undefined && { upiId: upiId || null }),
            ...(upiQrCode !== undefined && { upiQrCode: upiQrCode || null }),
            ...(razorpayId !== undefined && { razorpayAccountId: razorpayId || null })
          }
        });
      }
    }

    const updatedUser = await prisma.user.update({
      where: { id: userId },
      data: {
        ...(name && { name }),
        ...(phone && { phone }),
        ...(avatarUrl !== undefined && { avatarUrl }),
      },
      include: {
        partner: true
      }
    });

    res.json({ user: sanitizeUser(updatedUser) });
  } catch (error) {
    console.error('Error updating profile:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Change user password
 * @route POST /api/auth/change-password
 * @access Private
 */
const changePassword = async (req, res) => {
  try {
    const userId = req.user.id;
    const { currentPassword, newPassword } = req.body;

    if (!currentPassword || !newPassword) {
      return res.status(400).json({ error: 'Current password and new password are required' });
    }

    const user = await prisma.user.findUnique({ where: { id: userId } });
    if (!user) {
      return res.status(404).json({ error: 'User not found' });
    }

    const isValidPassword = await bcrypt.compare(currentPassword, user.password);
    if (!isValidPassword) {
      return res.status(400).json({ error: 'Incorrect current password' });
    }

    const passwordStrengthRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/;
    if (!passwordStrengthRegex.test(newPassword)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long, contain an uppercase letter, a lowercase letter, a digit, and a special character' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    await prisma.user.update({
      where: { id: userId },
      data: { password: hashedPassword, refreshToken: null }
    });

    res.status(200).json({ message: 'Password changed successfully' });
  } catch (error) {
    console.error('Error changing password:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Request password reset OTP
 * @route POST /api/auth/forgot-password
 * @access Public
 */
const forgotPassword = async (req, res) => {
  try {
    const { email } = req.body;

    if (!email) {
      return res.status(400).json({ error: 'Email is required' });
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return res.status(400).json({ error: 'Invalid email format' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(email);
    const genericMessage = 'If an account exists with that email, a password reset OTP has been sent.';

    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!user) {
      // Prevent account enumeration: return the exact same response shape and status
      return res.status(200).json({ status: 'success', message: genericMessage });
    }

    let otpData;
    try {
      otpData = await otpService.issueOtp({
        purpose: OTP_PURPOSES.PASSWORD_RESET,
        identifier: normalizedEmail,
        binding: 'password-reset',
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    let emailResult;
    try {
      emailResult = await sendEmail({
        to: normalizedEmail,
        subject: 'Reset your Furzo Password',
        html: `
        <div style="font-family: Arial, sans-serif; max-width: auto; margin: 0 auto; padding: 20px; border: 5px solid #bdf9aeff; border-radius: 8px;">
          <h1 style="text-align: center;">Welcome to Furzo!</h1>
          <h2 style="color: #346c02; text-align: center;">Reset Code</h2>
          <p>Please use the following OTP code to reset your password:</p>
          <div style="text-align: center; margin: 20px 0;">
            <span style="font-size: 2rem; font-weight: bold; letter-spacing: 5px; color: #346c02;">${otpData.otp}</span>
          </div>
          <p style="font-size: 0.9rem; color: #666;">Thank you for using Furzo!</p>
          <p style="font-size: 0.9rem; color: #666;">This code is valid for 5 minutes.</p>
          <p style="font-size: 0.9rem; color: #666;">Disclaimer: This is an auto-generated email. Please do not reply to this email.</p>
          <p style="font-size: 0.9rem; color: #666;">If you didn't request this code, please ignore this email.</p>
        </div>
      `
      });
    } catch (sendErr) {
      emailResult = { success: false, error: sendErr.message || String(sendErr) };
    }

    if (!emailResult || !emailResult.success) {
      console.error(`❌ [Forgot Password Error] Failed to send reset email: ${emailResult?.error}`);
      if (otpService.isDefinitiveEmailFailure(emailResult)) {
        await otpService.rollbackOtp({
          purpose: OTP_PURPOSES.PASSWORD_RESET,
          identifier: normalizedEmail,
          nonce: otpData.nonce,
        });
        return res.status(502).json({ error: 'Failed to send password reset email. Please try again.' });
      }
    } else {
      console.log('✅ [Forgot Password Success] Reset email sent.');
    }

    res.status(200).json({ status: 'success', message: genericMessage });
  } catch (error) {
    console.error('Error requesting password reset:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Verify OTP and reset password
 * @route POST /api/auth/reset-password
 * @access Public
 */
const resetPassword = async (req, res) => {
  try {
    const { email, otp, newPassword } = req.body;

    if (!email || !otp || !newPassword) {
      return res.status(400).json({ error: 'Email, OTP, and new password are required' });
    }

    const passwordStrengthRegex = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)(?=.*[\W_]).{8,}$/;
    if (!passwordStrengthRegex.test(newPassword)) {
      return res.status(400).json({ error: 'Password must be at least 8 characters long, contain an uppercase letter, a lowercase letter, a digit, and a special character' });
    }

    const normalizedEmail = otpService.normalizeIdentifier(email);

    try {
      await otpService.verifyOtp({
        purpose: OTP_PURPOSES.PASSWORD_RESET,
        identifier: normalizedEmail,
        otp,
        binding: 'password-reset',
      });
    } catch (otpErr) {
      return handleOtpError(otpErr, res);
    }

    const user = await prisma.user.findUnique({ where: { email: normalizedEmail } });
    if (!user) {
      return res.status(400).json({ error: 'Invalid or expired OTP code' });
    }

    const hashedPassword = await bcrypt.hash(newPassword, 10);

    try {
      await prisma.user.update({
        where: { email: normalizedEmail },
        data: {
          password: hashedPassword,
          isEmailVerified: true,
          refreshToken: null,
        }
      });
    } catch (dbErr) {
      console.error('Database error resetting password after OTP consumption:', dbErr);
      return res.status(500).json({
        error: 'Reset code was accepted, but we could not update your password right now. Please request a new code and try again.'
      });
    }

    console.log('✅ [Forgot Password Success] Password reset successfully.');

    res.status(200).json({ status: 'success', message: 'Password has been reset successfully' });
  } catch (error) {
    console.error('Error resetting password:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  register,
  registerPartner,
  sendRegistrationOtp,
  verifyRegistrationOtp,
  login,
  refresh,
  logout,
  verifyEmail,
  requestEmailOtp,
  updateProfile,
  changePassword,
  forgotPassword,
  resetPassword,
};
