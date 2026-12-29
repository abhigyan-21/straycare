const prisma = require('../../db/prisma');
const { sendPushNotification } = require('../../utils/firebase');
const { analyzeAnimalImage, sanitizeVisionError, AI_DISCLAIMER } = require('../../services/animalVisionService');
const visionAssessmentService = require('../../services/visionAssessment.service');
const { decodeAndValidateImage, VisionAssessmentError } = visionAssessmentService;
const { sendEmail } = require('../../services/email.service');
const { cloudinary } = require('../../utils/cloudinary');
const { escapeHtml } = require('../../utils/escapeHtml');
const { buildRescueReportEmail } = require('./reportEmail.template');

const MANUAL_VERIFICATION_STATUSES = new Set([
  'INSUFFICIENT_INFORMATION',
  'FAILED',
  'TIMEOUT',
  'API_UNAVAILABLE',
]);

function mapVisionFailureStatus(safeFailure) {
  if (safeFailure.errorCode === 'TIMEOUT') return 'TIMEOUT';
  if (safeFailure.errorCode === 'RATE_LIMITED' || safeFailure.errorCode === 'UNAVAILABLE') return 'API_UNAVAILABLE';
  return 'FAILED';
}

async function runImageScreening({ normalizedDataUrl, userId, ip, imageHash }) {
  // Check shared per-user / per-IP / global quota BEFORE calling Gemini
  await visionAssessmentService.consumeVisionQuota({ userId, ip });

  const locked = await visionAssessmentService.acquireInflightLock({ userId, imageHash });
  if (!locked) {
    throw new VisionAssessmentError(
      'ANALYSIS_IN_PROGRESS',
      'Analysis for this image is already in progress. Please wait a moment.',
      409
    );
  }

  try {
    // Pure image-based screening (user description may be edited after analysis)
    const assessment = await analyzeAnimalImage(normalizedDataUrl, '');
    if (assessment.status === 'NON_ANIMAL') {
      await visionAssessmentService.recordNonAnimalRejection({ userId, imageHash });
    }
    return {
      status: assessment.status,
      assessment,
    };
  } catch (visionError) {
    const safeFailure = sanitizeVisionError(visionError);
    const status = mapVisionFailureStatus(safeFailure);
    console.error(`[AI Vision] Screening failed (${status}): ${visionError.status || visionError.code || 'ERR'}`);
    return {
      status,
      assessment: {
        ...safeFailure,
        status,
      },
    };
  } finally {
    await visionAssessmentService.releaseInflightLock({ userId, imageHash });
  }
}
const {
  PUBLIC_USER_SELECT,
  isAdmin,
  isPartnerStaff,
  isAuthorizedReportParticipant,
  isValidLatLng,
} = require('../../utils/serializers');

const calculateDistance = (lat1, lon1, lat2, lon2) => {
  if (lat1 == null || lon1 == null || lat2 == null || lon2 == null) return null;
  const R = 6371; // Radius of the earth in km
  const dLat = (lat2 - lat1) * Math.PI / 180;
  const dLon = (lon2 - lon1) * Math.PI / 180;
  const a =
    Math.sin(dLat/2) * Math.sin(dLat/2) +
    Math.cos(lat1 * Math.PI / 180) * Math.cos(lat2 * Math.PI / 180) *
    Math.sin(dLon/2) * Math.sin(dLon/2);
  const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1-a));
  return R * c; // Distance in km
};

/**
 * @desc Pre-submission AI animal image analysis (stores temporary assessment in Redis, no Cloudinary/DB writes)
 * @route POST /api/reports/analyze-image
 * @access Private
 */
const analyzeReportImage = async (req, res) => {
  try {
    const userId = req.user.id;
    const rawImage = req.body?.image || (Array.isArray(req.body?.mediaUrls) ? req.body.mediaUrls[0] : null);

    let validatedImage;
    try {
      validatedImage = decodeAndValidateImage(rawImage);
    } catch (imgErr) {
      if (imgErr instanceof VisionAssessmentError) {
        return res.status(imgErr.statusCode).json({ error: imgErr.message, code: imgErr.code });
      }
      throw imgErr;
    }

    // Block re-analysis bypass when this exact image was already rejected as NON_ANIMAL
    if (await visionAssessmentService.isImagePreviouslyRejected({ userId, imageHash: validatedImage.imageHash })) {
      return res.status(422).json({
        error: 'This image was previously identified as not containing an animal. Please upload a different photograph.',
        code: 'NON_ANIMAL_PREVIOUSLY_REJECTED',
        status: 'NON_ANIMAL',
        assessment: {
          status: 'NON_ANIMAL',
          assessmentStatus: 'NON_ANIMAL',
          summary: 'No real animal was detected in this image.',
          disclaimer: AI_DISCLAIMER,
        },
      });
    }

    let screening;
    try {
      screening = await runImageScreening({
        normalizedDataUrl: validatedImage.normalizedDataUrl,
        userId,
        ip: req.ip,
        imageHash: validatedImage.imageHash,
      });
    } catch (screenErr) {
      if (screenErr instanceof VisionAssessmentError) {
        return res.status(screenErr.statusCode).json({ error: screenErr.message, code: screenErr.code });
      }
      throw screenErr;
    }

    const stored = await visionAssessmentService.storeAssessment({
      userId,
      imageHash: validatedImage.imageHash,
      status: screening.status,
      assessment: screening.assessment,
    });

    res.status(200).json({
      assessmentId: stored.assessmentId,
      status: screening.status,
      assessment: screening.assessment,
      expiresAt: stored.expiresAt,
      ttlSeconds: stored.ttlSeconds,
      storageAvailable: stored.storageAvailable,
      requiresManualVerification: MANUAL_VERIFICATION_STATUSES.has(screening.status),
    });
  } catch (error) {
    console.error('Error analyzing report image:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Create a new animal report (validation-first: blocks NON_ANIMAL, reuses Redis assessment)
 * @route POST /api/reports
 * @access Private
 */
const createReport = async (req, res) => {
  let reservedAssessmentId = null;
  let reservationToken = null;
  let uploadedPublicId = null;
  let reportCommitted = false;

  try {
    const {
      locationLat,
      locationLng,
      description,
      mediaUrls,
      assessmentId,
      manualVerificationConfirmed,
    } = req.body;
    const reporterId = req.user.id;

    if (locationLat === undefined || locationLng === undefined || !isValidLatLng(locationLat, locationLng)) {
      return res.status(400).json({ error: 'Valid location coordinates are required' });
    }
    if (!description || !String(description).trim()) {
      return res.status(400).json({ error: 'Description is required' });
    }

    // Explicitly enforce single-image submission (matches Emergency.jsx)
    if (!Array.isArray(mediaUrls) || mediaUrls.length !== 1) {
      return res.status(400).json({ error: 'Exactly one animal photograph is required' });
    }

    // Always decode & validate actual image bytes + dimensions server-side (never trust client AI claims)
    let validatedImage;
    try {
      validatedImage = decodeAndValidateImage(mediaUrls[0]);
    } catch (imgErr) {
      if (imgErr instanceof VisionAssessmentError) {
        return res.status(imgErr.statusCode).json({ error: imgErr.message, code: imgErr.code });
      }
      throw imgErr;
    }

    // Block bypass of a previously rejected NON_ANIMAL image (even without assessmentId or during Gemini outage)
    if (await visionAssessmentService.isImagePreviouslyRejected({ userId: reporterId, imageHash: validatedImage.imageHash })) {
      return res.status(422).json({
        error: 'This image was previously identified as not containing an animal. Please upload a different photograph.',
        code: 'NON_ANIMAL_PREVIOUSLY_REJECTED',
      });
    }

    let screeningStatus = null;
    let screeningAssessment = null;

    // Path A: Reuse pre-submission Redis assessment (atomic reservation prevents replay/race)
    if (assessmentId && visionAssessmentService.isReady()) {
      try {
        const reserved = await visionAssessmentService.reserveAssessment({
          assessmentId,
          userId: reporterId,
          imageHash: validatedImage.imageHash,
        });
        reservedAssessmentId = assessmentId;
        reservationToken = reserved.reservationToken;
        screeningStatus = reserved.status;
        screeningAssessment = reserved.assessment;
      } catch (reserveErr) {
        if (reserveErr instanceof VisionAssessmentError) {
          return res.status(reserveErr.statusCode).json({ error: reserveErr.message, code: reserveErr.code });
        }
        throw reserveErr;
      }
    } else {
      // Path B: Direct API call or Redis unavailable — rate-limited server-side Gemini directly (prevents bypass!)
      try {
        const direct = await runImageScreening({
          normalizedDataUrl: validatedImage.normalizedDataUrl,
          userId: reporterId,
          ip: req.ip,
          imageHash: validatedImage.imageHash,
        });
        screeningStatus = direct.status;
        screeningAssessment = direct.assessment;
      } catch (screenErr) {
        if (screenErr instanceof VisionAssessmentError) {
          return res.status(screenErr.statusCode).json({ error: screenErr.message, code: screenErr.code });
        }
        throw screenErr;
      }
    }

    // Hard block confirmed non-animal images before Cloudinary upload or DB write
    if (screeningStatus === 'NON_ANIMAL') {
      await visionAssessmentService.recordNonAnimalRejection({ userId: reporterId, imageHash: validatedImage.imageHash });
      if (reservedAssessmentId && reservationToken) {
        await visionAssessmentService.consumeAssessment({ assessmentId: reservedAssessmentId, reservationToken });
      }
      return res.status(422).json({
        error: 'No animal was detected in this image. Please upload a clear photograph of the animal.',
        code: 'NON_ANIMAL',
        assessment: screeningAssessment,
      });
    }

    const needsManualVerification = MANUAL_VERIFICATION_STATUSES.has(screeningStatus);
    if (needsManualVerification && manualVerificationConfirmed !== true) {
      // Release reservation so the user can confirm and retry with the same assessment
      if (reservedAssessmentId && reservationToken) {
        await visionAssessmentService.releaseAssessment({ assessmentId: reservedAssessmentId, reservationToken });
        reservedAssessmentId = null;
        reservationToken = null;
      }
      return res.status(400).json({
        error: 'Please explicitly confirm manual verification to submit this emergency report.',
        code: 'MANUAL_VERIFICATION_REQUIRED',
        status: screeningStatus,
      });
    }

    // Upload to Cloudinary ONLY AFTER validation succeeds
    let processedMediaUrls = [];
    try {
      const result = await cloudinary.uploader.upload(validatedImage.normalizedDataUrl, {
        folder: 'straycare/reports',
        resource_type: 'image',
      });
      uploadedPublicId = result.public_id || null;
      processedMediaUrls.push(result.secure_url);
    } catch (uploadErr) {
      console.error('Cloudinary upload error:', uploadErr.message);
      if (reservedAssessmentId && reservationToken) {
        await visionAssessmentService.releaseAssessment({ assessmentId: reservedAssessmentId, reservationToken });
      }
      return res.status(502).json({ error: 'Failed to upload image. Please try again.' });
    }

    const finalAiVisionData = {
      ...(screeningAssessment && typeof screeningAssessment === 'object' ? screeningAssessment : {}),
      status: screeningStatus,
      verificationMode: needsManualVerification ? 'MANUAL_VERIFICATION_REQUIRED' : 'AI_SCREENED',
      manualVerificationConfirmed: Boolean(needsManualVerification && manualVerificationConfirmed === true),
      imageBasedOnly: true,
      disclaimer: AI_DISCLAIMER,
    };

    const report = await prisma.animalReport.create({
      data: {
        reporterId,
        locationLat: parseFloat(locationLat),
        locationLng: parseFloat(locationLng),
        description: String(description).trim(),
        mediaUrls: processedMediaUrls,
        aiVisionData: finalAiVisionData,
      },
      include: {
        reporter: {
          select: PUBLIC_USER_SELECT,
        },
      },
    });

    reportCommitted = true;

    // Consume reservation permanently only AFTER DB write succeeds; never delete a committed report's asset
    if (reservedAssessmentId && reservationToken) {
      const consumed = await visionAssessmentService.consumeAssessment({ assessmentId: reservedAssessmentId, reservationToken });
      if (!consumed) {
        console.warn(`[VisionAssessment] Report ${report.id} committed, but Redis consume failed.`);
      }
      reservedAssessmentId = null;
      reservationToken = null;
    }

    if (req.emitToNearbyRescuers) {
      req.emitToNearbyRescuers('new-report', report, report.locationLat, report.locationLng);
    }

    // Notify nearby rescuers (within 50 km radius)
    const rescuers = await prisma.user.findMany({
      where: {
        role: 'RESCUER',
        fcmToken: { not: null },
        pushNotificationsEnabled: true,
      },
      include: { partner: true, generalVolunteer: true },
    });

    const repLat = parseFloat(locationLat);
    const repLng = parseFloat(locationLng);

    rescuers.forEach((rescuer) => {
      const rescuerLat = rescuer.partner?.lat || rescuer.generalVolunteer?.lat;
      const rescuerLng = rescuer.partner?.lng || rescuer.generalVolunteer?.lng;
      if (rescuerLat != null && rescuerLng != null) {
        const distance = calculateDistance(repLat, repLng, rescuerLat, rescuerLng);
        if (distance <= 50) {
          sendPushNotification(
            rescuer.fcmToken,
            'New Rescue Request Nearby!',
            'A new animal in distress has been reported near your location. Check the app for details.'
          );
        }
      }
    });

    // Send confirmation email with formatted HTML summary (non-blocking)
    if (req.user.email) {
      const { subject, html, text } = buildRescueReportEmail({
        report,
        aiVisionData: finalAiVisionData,
        reporterName: req.user.name,
      });
      sendEmail({
        to: req.user.email,
        subject,
        html,
        text,
      }).catch((err) => console.error('Failed to send report confirmation email:', err.message));
    }

    res.status(201).json(report);
  } catch (error) {
    console.error('Error creating report:', error.message);

    // Clean up orphaned Cloudinary upload ONLY if DB commit did NOT succeed
    if (uploadedPublicId && !reportCommitted) {
      await cloudinary.uploader.destroy(uploadedPublicId, { resource_type: 'image' }).catch(() => {});
    }
    // Release Redis assessment reservation so user can retry
    if (reservedAssessmentId && reservationToken && !reportCommitted) {
      await visionAssessmentService.releaseAssessment({ assessmentId: reservedAssessmentId, reservationToken });
    }

    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get all animal reports submitted by the logged-in user
 * @route GET /api/reports/my
 * @access Private
 */
const getMyReports = async (req, res) => {
  try {
    const reporterId = req.user.id;
    const reports = await prisma.animalReport.findMany({
      where: { reporterId },
      include: {
        partner: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    res.json(reports);
  } catch (error) {
    console.error('Error fetching my reports:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get all animal reports assigned to the logged-in rescuer
 * @route GET /api/reports/my-rescues
 * @access Private (Rescuer/Admin)
 */
const getMyRescues = async (req, res) => {
  try {
    const rescuerId = req.user.id;
    const reports = await prisma.animalReport.findMany({
      where: { assignedRescuerId: rescuerId },
      include: {
        reporter: {
          select: {
            id: true,
            name: true,
            phone: true,
            avatarUrl: true,
          },
        },
        partner: {
          select: {
            id: true,
            name: true,
          },
        },
        pet: true,
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    res.json(reports);
  } catch (error) {
    console.error('Error fetching my rescues:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get all animal reports (for feed/general view)
 * @route GET /api/reports
 * @access Public
 */
const getReports = async (req, res) => {
  try {
    const reports = await prisma.animalReport.findMany({
      include: {
        reporter: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            phone: true,
          },
        },
        partner: {
          select: {
            id: true,
            name: true,
          },
        },
      },
      orderBy: {
        createdAt: 'desc',
      },
    });
    res.json(reports);
  } catch (error) {
    console.error('Error fetching reports:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get details of a specific animal report
 * @route GET /api/reports/:id
 * @access Public
 */
const getReportById = async (req, res) => {
  try {
    const { id } = req.params;
    const report = await prisma.animalReport.findUnique({
      where: { id },
      include: {
        reporter: {
          select: {
            id: true,
            name: true,
            avatarUrl: true,
            phone: true,
          },
        },
        partner: {
          select: {
            id: true,
            name: true,
            address: true,
            city: true,
            state: true,
            phone: true,
            lat: true,
            lng: true,
          },
        },
        medicalRecords: true,
        pet: true,
      },
    });

    if (!report) {
      return res.status(404).json({ error: 'Report not found' });
    }

    const authorized = isAuthorizedReportParticipant(req.user, report);

    // Public / unauthorized viewers receive a restricted status view (no PII, no medical records, no live rescuer coords)
    if (!authorized) {
      return res.json({
        id: report.id,
        status: report.status,
        rescuePhase: report.rescuePhase,
        description: report.description,
        mediaUrls: report.mediaUrls,
        locationLat: report.locationLat,
        locationLng: report.locationLng,
        createdAt: report.createdAt,
        updatedAt: report.updatedAt,
        aiVisionData: report.aiVisionData,
        partner: report.partner ? {
          id: report.partner.id,
          name: report.partner.name,
          city: report.partner.city,
          state: report.partner.state,
        } : null,
        isRestrictedView: true,
      });
    }

    let rescuer = null;
    if (report.assignedRescuerId) {
      rescuer = await prisma.user.findUnique({
        where: { id: report.assignedRescuerId },
        select: {
          id: true,
          name: true,
          email: true,
          contact: true,
          phone: true,
          avatarUrl: true,
          partner: {
            select: {
              id: true,
              name: true,
              address: true,
              phone: true,
              lat: true,
              lng: true,
            }
          }
        }
      });
    }

    res.json({ ...report, rescuer, isRestrictedView: false });
  } catch (error) {
    console.error('Error fetching report:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update the status of an animal report
 * @route PATCH /api/reports/:id/status
 * @access Private (Assigned rescuer, assigned partner staff, or Admin)
 */
const updateReportStatus = async (req, res) => {
  try {
    const { id } = req.params;
    const { status } = req.body;

    if (!status) {
      return res.status(400).json({ error: 'Status is required' });
    }

    const validStatuses = ['REPORTED', 'ASSIGNED', 'RESCUED', 'TREATED', 'ADOPTED'];
    if (!validStatuses.includes(status)) {
      return res.status(400).json({ error: 'Invalid status' });
    }

    const existing = await prisma.animalReport.findUnique({
      where: { id },
      select: { id: true, reporterId: true, assignedRescuerId: true, assignedPartnerId: true },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Report not found' });
    }

    const canUpdate =
      isAdmin(req.user) ||
      existing.assignedRescuerId === req.user.id ||
      (isPartnerStaff(req.user) && existing.assignedPartnerId === req.user.partnerId);
    if (!canUpdate) {
      return res.status(403).json({ error: 'Forbidden: You are not authorized to update this report status' });
    }

    const report = await prisma.animalReport.update({
      where: { id },
      data: { status },
      include: {
        reporter: {
          select: { id: true, name: true, avatarUrl: true, fcmToken: true, pushNotificationsEnabled: true },
        },
      },
    });

    const fcmToken = report.reporter?.pushNotificationsEnabled !== false ? report.reporter?.fcmToken : null;
    const safeReport = {
      ...report,
      reporter: report.reporter ? {
        id: report.reporter.id,
        name: report.reporter.name,
        avatarUrl: report.reporter.avatarUrl,
      } : null,
    };

    if (req.emitToNearbyRescuers) {
      req.emitToNearbyRescuers('report-updated', safeReport, report.locationLat, report.locationLng);
    }

    if (fcmToken) {
      sendPushNotification(
        fcmToken,
        'Rescue Report Updated',
        `Your report status is now ${status}. Thank you for using Furzo.`
      );
    }

    res.json(safeReport);
  } catch (error) {
    console.error('Error updating report status:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Assign a report to a rescuer or clinic
 * @route PATCH /api/reports/:id/assign
 * @access Private (Rescuer self-assign, Partner staff, or Admin)
 */
const assignReport = async (req, res) => {
  try {
    const { id } = req.params;
    const { rescuerId, partnerId } = req.body;

    const currentReport = await prisma.animalReport.findUnique({ where: { id } });
    if (!currentReport) {
      return res.status(404).json({ error: 'Report not found' });
    }

    // Non-admin RESCUERs may only self-assign unassigned reports
    if (req.user.role === 'RESCUER') {
      if (currentReport.assignedRescuerId && currentReport.assignedRescuerId !== req.user.id) {
        return res.status(403).json({ error: 'Forbidden: This report is already assigned to another rescuer' });
      }
      if (rescuerId && rescuerId !== req.user.id) {
        return res.status(403).json({ error: 'Forbidden: Rescuers can only assign reports to themselves' });
      }
    } else if (isPartnerStaff(req.user)) {
      if (currentReport.assignedPartnerId && currentReport.assignedPartnerId !== req.user.partnerId) {
        return res.status(403).json({ error: 'Forbidden: Report belongs to another partner' });
      }
      if (partnerId && partnerId !== req.user.partnerId) {
        return res.status(403).json({ error: 'Forbidden: Cannot assign report to another partner' });
      }
    } else if (!isAdmin(req.user)) {
      return res.status(403).json({ error: 'Forbidden: Insufficient permissions' });
    }

    const data = {};
    if (rescuerId) data.assignedRescuerId = rescuerId;
    if (partnerId) {
      data.assignedPartnerId = partnerId;
    } else if (rescuerId) {
      const rescuer = await prisma.user.findUnique({
        where: { id: rescuerId },
        select: { partnerId: true }
      });
      if (rescuer?.partnerId) {
        data.assignedPartnerId = rescuer.partnerId;
      }
    }

    // Auto-update status to ASSIGNED if not already rescued
    if (currentReport.status === 'REPORTED') {
      data.status = 'ASSIGNED';
    }

    const report = await prisma.animalReport.update({
      where: { id },
      data,
    });

    if (req.emitToNearbyRescuers) {
      req.emitToNearbyRescuers('report-updated', report, report.locationLat, report.locationLng);
    }

    res.json(report);
  } catch (error) {
    console.error('Error assigning report:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update the rescue phase for an assigned report
 * @route PATCH /api/reports/:id/phase
 * @access Private (Assigned rescuer)
 */
const updateRescuePhase = async (req, res) => {
  try {
    const { id } = req.params;
    const { phase } = req.body;

    const validPhases = ['HEADING_TO_ANIMAL', 'HEADING_TO_CLINIC', null];
    if (!validPhases.includes(phase)) {
      return res.status(400).json({ error: 'Invalid phase. Must be HEADING_TO_ANIMAL, HEADING_TO_CLINIC, or null.' });
    }

    const existing = await prisma.animalReport.findUnique({
      where: { id },
      select: { id: true, assignedRescuerId: true },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Report not found' });
    }
    if (existing.assignedRescuerId !== req.user.id && !isAdmin(req.user)) {
      return res.status(403).json({ error: 'Forbidden: Only the assigned rescuer can update the rescue phase' });
    }

    const report = await prisma.animalReport.update({
      where: { id },
      data: { rescuePhase: phase },
    });

    if (req.emitToNearbyRescuers) {
      req.emitToNearbyRescuers('report-updated', report, report.locationLat, report.locationLng);
    }

    res.json(report);
  } catch (error) {
    console.error('Error updating rescue phase:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update the live location of a rescuer for a specific report
 * @route PATCH /api/reports/:id/location
 * @access Private (Assigned rescuer)
 */
const updateRescuerLocation = async (req, res) => {
  try {
    const { id } = req.params;
    const { lat, lng } = req.body;

    if (!isValidLatLng(lat, lng)) {
      return res.status(400).json({ error: 'Valid latitude and longitude are required' });
    }

    const existing = await prisma.animalReport.findUnique({
      where: { id },
      select: { id: true, assignedRescuerId: true },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Report not found' });
    }
    if (existing.assignedRescuerId !== req.user.id && !isAdmin(req.user)) {
      return res.status(403).json({ error: 'Forbidden: Only the assigned rescuer can update location' });
    }

    const report = await prisma.animalReport.update({
      where: { id },
      data: {
        rescuerLat: parseFloat(lat),
        rescuerLng: parseFloat(lng),
        lastTracked: new Date(),
      },
    });

    res.json(report);
  } catch (error) {
    console.error('Error updating rescuer location:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get all reports assigned to the current user's clinic
 * @route GET /api/reports/clinic
 * @access Private (Vet/Admin)
 */
const getClinicReports = async (req, res) => {
  try {
    const partnerId = req.user.partnerId;
    if (!partnerId) {
      return res.status(400).json({ error: 'You are not associated with any partner' });
    }

    const reports = await prisma.animalReport.findMany({
      where: { assignedPartnerId: partnerId },
      include: {
        reporter: {
          select: { name: true, avatarUrl: true, phone: true }
        }
      },
      orderBy: { createdAt: 'desc' }
    });

    res.json(reports);
  } catch (error) {
    console.error('Error fetching clinic reports:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get all verified clinics
 * @route GET /api/reports/clinics
 * @access Private
 */
const getClinics = async (req, res) => {
  try {
    const clinics = await prisma.partner.findMany({
      where: {
        verificationStatus: 'VERIFIED',
        lat: { not: null },
        lng: { not: null }
      },
      select: {
        id: true,
        name: true,
        lat: true,
        lng: true,
        address: true,
        phone: true,
      }
    });
    res.json(clinics);
  } catch (error) {
    console.error('Error fetching clinics:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  analyzeReportImage,
  createReport,
  getMyReports,
  getReports,
  getReportById,
  updateReportStatus,
  assignReport,
  updateRescuerLocation,
  updateRescuePhase,
  getClinicReports,
  getMyRescues,
  getClinics,
};
