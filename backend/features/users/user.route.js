const express = require('express');
const router = express.Router();
const userController = require('./user.controller');
const { verifyToken, allowRoles } = require('../auth/auth.middleware');
const { otpIpLimiter } = require('../../utils/rateLimiters');

// Token verification is required for all user routes
router.use(verifyToken);

router.get('/notification-preferences', userController.getNotificationPreferences);
router.patch('/notification-preferences', userController.updateNotificationPreferences);
router.post('/fcm-token', userController.saveFcmToken);
router.post('/rescuer-location', userController.updateRescuerLocation);

router.post('/upgrade-rescuer/request-otp', otpIpLimiter, allowRoles('USER', 'VET', 'ADMIN', 'NGO'), userController.requestRescuerUpgradeOtp);
router.post('/upgrade-rescuer/verify-otp', otpIpLimiter, allowRoles('USER', 'VET', 'ADMIN', 'NGO'), userController.verifyRescuerUpgradeOtp);
router.post('/leave-rescuer-role', allowRoles('RESCUER'), userController.leaveRescuerRole);

// Profile is accessible to all authenticated users
router.get('/profile', userController.getProfile);

// The routes below are restricted to Vet/Clinic/NGO staff or Admins
router.use(allowRoles('VET', 'ADMIN', 'NGO'));

router.get('/rescuers', userController.getClinicRescuers);
router.post('/rescuers/request-add-otp', otpIpLimiter, userController.requestAddRescuerOtp);
router.post('/rescuers/add', otpIpLimiter, userController.addRescuer);
router.post('/rescuers/remove/:id', userController.removeRescuer);

module.exports = router;
