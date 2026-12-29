const express = require('express');
const router = express.Router();
const authController = require('./auth.controller');
const { verifyToken } = require('./auth.middleware');
const rateLimit = require('express-rate-limit');

const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 50, // Max 50 requests per window
  handler: (req, res, next, options) => {
    console.warn(`[RateLimit Warning] Login rate limit exceeded for IP ${req.ip} on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { error: 'Too many login attempts from this IP, please try again later.' }
});

const registrationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 150, // Max 150 requests per window
  handler: (req, res, next, options) => {
    console.warn(`[RateLimit Warning] Registration rate limit exceeded for IP ${req.ip} on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { error: 'Too many registration requests from this IP, please try again later.' }
});

const { otpIpLimiter } = require('../../utils/rateLimiters');

router.post('/request-email-otp', otpIpLimiter, verifyToken, authController.requestEmailOtp);

router.post('/verify-email', otpIpLimiter, verifyToken, authController.verifyEmail);


router.post('/register', registrationLimiter, authController.register);
router.post('/send-registration-otp', otpIpLimiter, authController.sendRegistrationOtp);
router.post('/verify-registration-otp', otpIpLimiter, authController.verifyRegistrationOtp);
router.post('/register-partner', registrationLimiter, authController.registerPartner);
router.post('/login', loginLimiter, authController.login);
router.post('/refresh', authController.refresh);
router.post('/logout', authController.logout);

// Health check for frontend detection
router.get('/health', (req, res) => res.json({ status: 'ok' }));

// Example protected route for verification
router.get('/me', verifyToken, (req, res) => {
  res.json({ user: req.user });
});

router.patch('/profile', verifyToken, authController.updateProfile);
router.post('/change-password', verifyToken, authController.changePassword);
router.post('/forgot-password', otpIpLimiter, authController.forgotPassword);
router.post('/reset-password', otpIpLimiter, authController.resetPassword);

module.exports = router;
