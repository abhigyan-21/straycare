const express = require('express');
const router = express.Router();
const reportController = require('./report.controller');
const { verifyToken, optionalVerifyToken, allowRoles } = require('../auth/auth.middleware');
const {
  visionAnalyzeGlobalLimiter,
  visionAnalyzeIpLimiter,
  visionAnalyzeUserLimiter,
} = require('../../utils/rateLimiters');

// Pre-submission AI animal image analysis (authenticated, rate-limited)
router.post(
  '/analyze-image',
  verifyToken,
  visionAnalyzeGlobalLimiter,
  visionAnalyzeIpLimiter,
  visionAnalyzeUserLimiter,
  reportController.analyzeReportImage
);

// Create a new report (requires validated image assessment or server-side emergency check)
router.post('/', verifyToken, reportController.createReport);

// Get my reports
router.get('/my-reports', verifyToken, reportController.getMyReports);

// Get rescues (reports assigned to this rescuer)
router.get('/my-rescues', verifyToken, allowRoles('RESCUER', 'ADMIN'), reportController.getMyRescues);

// Get clinic reports
router.get('/clinic', verifyToken, allowRoles('VET', 'ADMIN', 'NGO'), reportController.getClinicReports);

// Get all reports (restricted to staff for map view)
router.get('/', verifyToken, allowRoles('ADMIN', 'VET', 'RESCUER', 'NGO'), reportController.getReports);

// Get all verified clinics for routing
router.get('/clinics', verifyToken, reportController.getClinics);

// Get report by ID (public returns restricted status view; authorized participants get full view)
router.get('/:id', optionalVerifyToken, reportController.getReportById);

// Update report status (restricted to staff)
router.patch('/:id/status', verifyToken, allowRoles('ADMIN', 'VET', 'RESCUER', 'NGO'), reportController.updateReportStatus);

// Assign a report
router.patch('/:id/assign', verifyToken, allowRoles('ADMIN', 'VET', 'NGO', 'RESCUER'), reportController.assignReport);

// Update rescuer location
router.patch('/:id/location', verifyToken, allowRoles('RESCUER'), reportController.updateRescuerLocation);

// Update rescue phase (heading to animal / heading to clinic)
router.patch('/:id/phase', verifyToken, allowRoles('RESCUER'), reportController.updateRescuePhase);

module.exports = router;