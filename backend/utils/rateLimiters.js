'use strict';

const rateLimit = require('express-rate-limit');

/**
 * Shared IP-based rate limiter for all OTP issuance and verification routes.
 * Relies on Express `app.set('trust proxy', 1)` (configured in index.js for Render).
 */
const otpIpLimiter = rateLimit({
  windowMs: 5 * 60 * 1000, // 5 minutes
  max: 10, // Max 10 OTP requests per 5 minutes per IP (cumulative identity limits enforced in Redis)
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    console.warn(`[RateLimit Warning] OTP IP limit exceeded for IP ${req.ip} on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { error: 'Too many OTP requests from this IP, please try again in 5 minutes.' },
});

const mockDonationLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // Max 15 mock donations per 15 minutes per IP
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    console.warn(`[RateLimit Warning] Mock donation limit exceeded for IP ${req.ip} on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { error: 'Too many demo donation requests. Please try again later.' },
});

const chatIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 15, // Guest chatbot quota protection per IP
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    console.warn(`[RateLimit Warning] Chat IP limit exceeded for IP ${req.ip} on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { reply: 'Too many chat requests. Please wait a few minutes and try again.' },
});

const chatGlobalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000, // 15 minutes
  max: 120, // Global quota cap across all IPs to prevent distributed API abuse
  keyGenerator: () => 'global-chat-quota',
  standardHeaders: true,
  legacyHeaders: false,
  handler: (req, res, _next, options) => {
    console.warn(`[RateLimit Warning] Global chat quota exceeded on route: ${req.originalUrl}`);
    res.status(options.statusCode).json(options.message);
  },
  message: { reply: 'AI assistant is temporarily busy. Please try again in a few minutes.' },
});

const volunteerActionLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many volunteer requests. Please try again later.' },
});

const visionAnalyzeGlobalLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 100, // Global quota cap across all IPs for Gemini Vision
  keyGenerator: () => 'global-vision-quota',
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'AI image analysis is temporarily busy. Please try again shortly.' },
});

const visionAnalyzeIpLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 20,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image analysis requests from this IP. Please try again later.' },
});

const visionAnalyzeUserLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 12,
  keyGenerator: (req) => `vision-user:${req.user?.id || 'anon'}`,
  validate: { keyGeneratorIpFallback: false },
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'Too many image analysis requests for your account. Please try again later.' },
});

module.exports = {
  otpIpLimiter,
  mockDonationLimiter,
  chatIpLimiter,
  chatGlobalLimiter,
  volunteerActionLimiter,
  visionAnalyzeGlobalLimiter,
  visionAnalyzeIpLimiter,
  visionAnalyzeUserLimiter,
};
