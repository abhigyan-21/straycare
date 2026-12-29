'use strict';

/**
 * Explicit Prisma select allowlists to prevent accidental exposure of
 * password hashes, refresh tokens, FCM tokens, or legacy OTP columns.
 */
const SAFE_USER_SELECT = Object.freeze({
  id: true,
  name: true,
  email: true,
  phone: true,
  contact: true,
  role: true,
  status: true,
  avatarUrl: true,
  isEmailVerified: true,
  isPhoneVerified: true,
  pushNotificationsEnabled: true,
  partnerId: true,
  createdAt: true,
  updatedAt: true,
});

const PUBLIC_USER_SELECT = Object.freeze({
  id: true,
  name: true,
  avatarUrl: true,
});

const PUBLIC_PARTNER_SELECT = Object.freeze({
  id: true,
  name: true,
  partnerType: true,
  address: true,
  city: true,
  state: true,
  lat: true,
  lng: true,
  verificationStatus: true,
});

const SENSITIVE_USER_KEYS = [
  'password',
  'refreshToken',
  'fcmToken',
  'emailOtp',
  'emailOtpExpiry',
  'phoneOtp',
  'phoneOtpExpiry',
];

function sanitizeUser(user) {
  if (!user || typeof user !== 'object') return user;
  const clean = { ...user };
  for (const key of SENSITIVE_USER_KEYS) {
    delete clean[key];
  }
  return clean;
}

/**
 * Strip sensitive user details before emitting a report over Socket.io.
 */
function sanitizeReportForBroadcast(report) {
  if (!report || typeof report !== 'object') return report;
  const safe = { ...report };
  if (safe.reporter) {
    safe.reporter = {
      id: safe.reporter.id,
      name: safe.reporter.name,
      avatarUrl: safe.reporter.avatarUrl || null,
    };
  }
  if (safe.rescuer) {
    safe.rescuer = {
      id: safe.rescuer.id,
      name: safe.rescuer.name,
      avatarUrl: safe.rescuer.avatarUrl || null,
    };
  }
  return safe;
}

/**
 * Centralized role & partner-ownership authorization helpers.
 * Uses actual Prisma Role enum: USER, RESCUER, VET, ADMIN, NGO.
 */
function isAdmin(user) {
  return Boolean(user && user.role === 'ADMIN');
}

function isPartnerStaff(user) {
  return Boolean(user && ['VET', 'NGO'].includes(user.role) && user.partnerId);
}

function canManagePartnerResource(user, targetPartnerId) {
  if (!user) return false;
  if (isAdmin(user)) return true;
  if (isPartnerStaff(user) && targetPartnerId && user.partnerId === targetPartnerId) {
    return true;
  }
  return false;
}

function isAuthorizedReportParticipant(user, report) {
  if (!user || !report) return false;
  if (isAdmin(user)) return true;
  if (report.reporterId === user.id) return true;
  if (report.assignedRescuerId && report.assignedRescuerId === user.id) return true;
  if (isPartnerStaff(user) && report.assignedPartnerId && report.assignedPartnerId === user.partnerId) {
    return true;
  }
  return false;
}

function isValidLatLng(lat, lng) {
  const latNum = Number(lat);
  const lngNum = Number(lng);
  return (
    Number.isFinite(latNum) &&
    Number.isFinite(lngNum) &&
    latNum >= -90 &&
    latNum <= 90 &&
    lngNum >= -180 &&
    lngNum <= 180
  );
}

module.exports = {
  SAFE_USER_SELECT,
  PUBLIC_USER_SELECT,
  PUBLIC_PARTNER_SELECT,
  sanitizeUser,
  sanitizeReportForBroadcast,
  isAdmin,
  isPartnerStaff,
  canManagePartnerResource,
  isAuthorizedReportParticipant,
  isValidLatLng,
};
