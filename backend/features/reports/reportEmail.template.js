'use strict';

const { escapeHtml } = require('../../utils/escapeHtml');

const DEFAULT_DISCLAIMER =
  'AI-generated visual screening only — not a veterinary diagnosis. Always have a qualified veterinarian evaluate the animal.';

const URGENCY_STYLES = {
  CRITICAL: { label: 'Critical Urgency', bg: '#FEE2E2', color: '#991B1B', border: '#FECACA' },
  HIGH: { label: 'High Urgency', bg: '#FFEDD5', color: '#9A3412', border: '#FED7AA' },
  MEDIUM: { label: 'Medium Urgency', bg: '#FEF3C7', color: '#92400E', border: '#FDE68A' },
  LOW: { label: 'Low Urgency', bg: '#D0F0C0', color: '#254D1E', border: '#B7E2A3' },
  UNKNOWN: { label: 'Urgency Unknown', bg: '#F1F5F0', color: '#4B5A47', border: '#D5E0D1' },
};

function formatLabel(value, fallback = 'Unknown') {
  if (value === null || value === undefined || value === '') return fallback;
  const text = String(value).trim();
  if (!text) return fallback;
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function getSafeImageUrl(url) {
  if (!url || typeof url !== 'string') return null;
  try {
    const parsed = new URL(url.trim());
    if (parsed.protocol === 'https:') return parsed.toString();
    return null;
  } catch {
    return null;
  }
}

function getSafeTrackingUrl(reportId) {
  const base = (process.env.FRONTEND_URL || 'https://furzo.vercel.app').trim().replace(/\/+$/, '');
  return `${base}/live-track/${encodeURIComponent(String(reportId))}`;
}

function buildTag(label, bg, color) {
  return `<span style="display:inline-block; margin:4px 6px 0 0; padding:3px 9px; border-radius:999px; background:${bg}; color:${color}; font-size:11px; font-weight:bold; line-height:1.4;">${escapeHtml(label)}</span>`;
}

function renderInjuriesHtml(injuries) {
  if (!Array.isArray(injuries) || injuries.length === 0) {
    return `
      <p style="margin:0; font-size:14px; color:#4b5a47; line-height:1.5;">
        No visible injuries were clearly detected in the submitted photo.
      </p>`;
  }

  return injuries
    .filter((item) => item && typeof item === 'object')
    .map((injury) => {
      const type = formatLabel(injury.type, 'Visible observation');
      const location = injury.location ? formatLabel(injury.location, '') : '';
      const tags = [];

      if (String(injury.bleeding).toUpperCase() === 'YES') {
        tags.push(buildTag('Bleeding', '#FEE2E2', '#991B1B'));
      }
      if (String(injury.openWound).toUpperCase() === 'YES') {
        tags.push(buildTag('Open Wound', '#FEE2E2', '#991B1B'));
      }
      if (String(injury.swelling).toUpperCase() === 'YES') {
        tags.push(buildTag('Swelling', '#FEF3C7', '#92400E'));
      }
      if (String(injury.abnormalPosition).toUpperCase() === 'YES') {
        tags.push(buildTag('Abnormal Position', '#FEF3C7', '#92400E'));
      }
      if (injury.confidenceLabel) {
        tags.push(buildTag(`${String(injury.confidenceLabel).toUpperCase()} confidence`, '#D0F0C0', '#254D1E'));
      }

      return `
        <div style="margin-top:10px; padding:12px 14px; background:#ffffff; border:1px solid #d5e7c9; border-radius:8px;">
          <div style="font-size:14px; font-weight:bold; color:#253322;">${escapeHtml(type)}</div>
          ${location ? `<div style="margin-top:2px; font-size:13px; color:#65725e;">Location: ${escapeHtml(location)}</div>` : ''}
          ${tags.length ? `<div style="margin-top:6px;">${tags.join('')}</div>` : ''}
        </div>`;
    })
    .join('');
}

function renderLimitationsHtml(limitations) {
  if (!Array.isArray(limitations) || limitations.length === 0) return '';

  const items = limitations
    .filter((entry) => typeof entry === 'string' && entry.trim().length > 0)
    .map((entry) => `<li style="margin:0 0 4px; font-size:13px; color:#65725e; line-height:1.5;">${escapeHtml(entry.trim())}</li>`)
    .join('');

  if (!items) return '';

  return `
    <div style="margin-top:16px; padding-top:12px; border-top:1px solid #d5e7c9;">
      <div style="font-size:12px; font-weight:bold; color:#4b5a47; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:6px;">
        Assessment Limitations
      </div>
      <ul style="margin:0; padding-left:18px;">
        ${items}
      </ul>
    </div>`;
}

function buildScreeningSectionHtml(aiData, verificationMode) {
  const status = String(aiData?.status || '').toUpperCase();
  const isManual = verificationMode === 'MANUAL_VERIFICATION_REQUIRED';

  if (status === 'INSUFFICIENT_INFORMATION') {
    return `
      <div style="background:#fffbeb; border:1px solid #fde68a; border-radius:10px; padding:18px 20px;">
        <div style="font-size:15px; font-weight:bold; color:#92400e; margin-bottom:6px;">
          Manual Verification Required
        </div>
        <p style="margin:0; font-size:14px; color:#78350f; line-height:1.5;">
          The submitted image was unclear or did not provide enough detail for automated visual screening.
          Our rescue team will review your report manually.
        </p>
      </div>`;
  }

  if (status === 'FAILED' || status === 'TIMEOUT' || status === 'API_UNAVAILABLE' || (!aiData?.summary && isManual)) {
    return `
      <div style="background:#f8faf7; border:1px solid #d8eecf; border-radius:10px; padding:18px 20px;">
        <div style="font-size:15px; font-weight:bold; color:#253322; margin-bottom:6px;">
          Unverified — Queued for Manual Review
        </div>
        <p style="margin:0; font-size:14px; color:#4b5a47; line-height:1.5;">
          Automated visual screening was temporarily unavailable when your report was submitted.
          Your rescue alert has still been sent to nearby responders for manual verification.
        </p>
      </div>`;
  }

  const urgencyKey = String(aiData?.urgency || 'UNKNOWN').toUpperCase();
  const urgency = URGENCY_STYLES[urgencyKey] || URGENCY_STYLES.UNKNOWN;
  const animalType = formatLabel(aiData?.animalType, 'Unknown');
  const ageCategory = formatLabel(aiData?.ageCategory, 'Unknown');
  const summary = aiData?.summary || 'Preliminary visual screening completed for the submitted image.';
  const mobilityObs = aiData?.mobility && typeof aiData.mobility === 'object' ? aiData.mobility.observation : '';
  const mobilityConfidence = aiData?.mobility && typeof aiData.mobility === 'object' ? aiData.mobility.confidenceLabel : '';
  const visibleDistress = typeof aiData?.visibleDistress === 'string' ? aiData.visibleDistress.trim() : '';
  const disclaimer = typeof aiData?.disclaimer === 'string' && aiData.disclaimer.trim() ? aiData.disclaimer.trim() : DEFAULT_DISCLAIMER;

  return `
    <div style="background:#edf6e6; border:1px solid #d5e7c9; border-radius:10px; padding:20px;">
      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:14px;">
        <tr>
          <td style="font-size:15px; font-weight:bold; color:#253322;">
            AI Visual Screening
          </td>
          <td align="right">
            <span style="display:inline-block; padding:4px 10px; border-radius:999px; background:${urgency.bg}; color:${urgency.color}; border:1px solid ${urgency.border}; font-size:11px; font-weight:bold; white-space:nowrap;">
              ${escapeHtml(urgency.label)}
            </span>
          </td>
        </tr>
      </table>

      <p style="margin:0 0 14px; font-size:14px; color:#354031; line-height:1.55;">
        ${escapeHtml(summary)}
      </p>

      <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:14px; background:#f8fbf5; border:1px solid #d5e7c9; border-radius:8px;">
        <tr>
          <td width="50%" style="padding:10px 14px; vertical-align:top; border-right:1px solid #d5e7c9;">
            <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px;">Animal Type</div>
            <div style="margin-top:3px; font-size:14px; font-weight:bold; color:#253322;">${escapeHtml(animalType)}</div>
          </td>
          <td width="50%" style="padding:10px 14px; vertical-align:top;">
            <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px;">Estimated Age</div>
            <div style="margin-top:3px; font-size:14px; font-weight:bold; color:#253322;">${escapeHtml(ageCategory)}</div>
          </td>
        </tr>
      </table>

      <div style="font-size:12px; font-weight:bold; color:#4b5a47; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:2px;">
        Visible Injury Observations
      </div>
      ${renderInjuriesHtml(aiData?.injuries)}

      ${(mobilityObs || visibleDistress) ? `
      <div style="margin-top:16px; padding-top:12px; border-top:1px solid #d5e7c9;">
        ${mobilityObs ? `
          <div style="margin-bottom:${visibleDistress ? '10px' : '0'};">
            <div style="font-size:12px; font-weight:bold; color:#4b5a47; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:3px;">
              Mobility${mobilityConfidence ? ` (${escapeHtml(String(mobilityConfidence).toUpperCase())} Confidence)` : ''}
            </div>
            <div style="font-size:13px; color:#354031; line-height:1.5;">${escapeHtml(mobilityObs)}</div>
          </div>` : ''}
        ${visibleDistress ? `
          <div>
            <div style="font-size:12px; font-weight:bold; color:#4b5a47; text-transform:uppercase; letter-spacing:0.5px; margin-bottom:3px;">
              Visible Distress
            </div>
            <div style="font-size:13px; color:#354031; line-height:1.5;">${escapeHtml(visibleDistress)}</div>
          </div>` : ''}
      </div>` : ''}

      ${renderLimitationsHtml(aiData?.limitations)}

      <p style="margin:14px 0 0; font-size:12px; font-style:italic; color:#65725e; line-height:1.5;">
        ${escapeHtml(disclaimer)}
      </p>
    </div>`;
}

function buildPlainText({ report, aiData, shortId, trackingUrl, screeningLabel, reporterName }) {
  const lines = [
    `Furzo — Rescue Report Received (#${shortId})`,
    '',
    reporterName ? `Hi ${reporterName},` : 'Hello,',
    'Thank you for reporting an animal in need. Nearby rescuers have been notified.',
    '',
    `Tracking ID: ${report.id}`,
    `Short Ref: #${shortId}`,
    `Status: ${report.status || 'REPORTED'}`,
    `Screening Mode: ${screeningLabel}`,
    report.description ? `Description: ${report.description}` : '',
    '',
  ].filter((line, idx, arr) => !(line === '' && arr[idx - 1] === ''));

  const status = String(aiData?.status || '').toUpperCase();
  if (status === 'COMPLETED') {
    lines.push('AI Visual Screening Summary:');
    lines.push(`- Urgency: ${String(aiData?.urgency || 'UNKNOWN').toUpperCase()}`);
    lines.push(`- Animal: ${formatLabel(aiData?.animalType)} (${formatLabel(aiData?.ageCategory)})`);
    if (aiData?.summary) lines.push(`- Summary: ${aiData.summary}`);
    if (Array.isArray(aiData?.injuries) && aiData.injuries.length > 0) {
      lines.push('- Visible Injuries:');
      for (const inj of aiData.injuries) {
        if (!inj || typeof inj !== 'object') continue;
        const details = [
          formatLabel(inj.type, 'Observation'),
          inj.location ? `at ${inj.location}` : '',
          String(inj.bleeding).toUpperCase() === 'YES' ? 'bleeding' : '',
          String(inj.openWound).toUpperCase() === 'YES' ? 'open wound' : '',
          String(inj.swelling).toUpperCase() === 'YES' ? 'swelling' : '',
        ].filter(Boolean).join(', ');
        lines.push(`  * ${details}`);
      }
    }
    if (aiData?.mobility?.observation) lines.push(`- Mobility: ${aiData.mobility.observation}`);
    if (aiData?.visibleDistress) lines.push(`- Visible Distress: ${aiData.visibleDistress}`);
    if (Array.isArray(aiData?.limitations) && aiData.limitations.length > 0) {
      lines.push(`- Limitations: ${aiData.limitations.join('; ')}`);
    }
    lines.push(`- Disclaimer: ${aiData?.disclaimer || DEFAULT_DISCLAIMER}`);
  } else if (status === 'INSUFFICIENT_INFORMATION') {
    lines.push('Screening Note: Image was unclear; queued for manual verification.');
  } else {
    lines.push('Screening Note: Automated screening unavailable; queued for manual verification.');
  }

  lines.push('', `Track live status: ${trackingUrl}`, '', '© 2026 Furzo. All rights reserved.');
  return lines.join('\n');
}

function buildRescueReportEmail({ report, aiVisionData, reporterName } = {}) {
  const aiData = aiVisionData && typeof aiVisionData === 'object' ? aiVisionData : {};
  const shortId = String(report.id).split('-')[0];
  const trackingUrl = getSafeTrackingUrl(report.id);
  const verificationMode = aiData.verificationMode || 'AI_SCREENED';
  const isManual = verificationMode === 'MANUAL_VERIFICATION_REQUIRED';
  const screeningLabel = isManual ? 'Manual Verification Required' : 'AI Screened';
  const screeningBadgeStyle = isManual
    ? 'background:#fef3c7; color:#92400e; border:1px solid #fde68a;'
    : 'background:#d0f0c0; color:#254d1e; border:1px solid #b7e2a3;';

  const safeImageUrl = Array.isArray(report.mediaUrls) ? getSafeImageUrl(report.mediaUrls[0]) : null;
  const submittedAt = report.createdAt ? new Date(report.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : '';

  const html = `
  <div style="margin:0; padding:20px; background-color:#f4f7f2; font-family:Arial, sans-serif;">
    <div style="max-width:600px; margin:0 auto; background:#ffffff; border-radius:12px; overflow:hidden; border:1px solid #d8eecf;">

      <!-- Header -->
      <div style="background:#346c02; padding:28px 30px; text-align:center;">
        <h1 style="margin:0; color:#ffffff; font-size:30px;">
          Furzo
        </h1>
        <p style="margin:8px 0 0; color:#d9f8d0; font-size:14px;">
          Rescue Report Received
        </p>
      </div>

      <!-- Content -->
      <div style="padding:32px 28px; color:#333333;">
        <h2 style="margin:0 0 12px; color:#346c02; font-size:21px;">
          Thank you for reporting an animal in need
        </h2>

        <p style="margin:0 0 20px; font-size:15px; line-height:1.6; color:#354031;">
          ${reporterName ? `Hi <strong>${escapeHtml(reporterName)}</strong>, your` : 'Your'} rescue report has been submitted and nearby rescuers have been notified. Keep your tracking ID handy for updates.
        </p>

        <!-- Report Metadata -->
        <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0" style="margin-bottom:22px; background:#f8faf7; border:1px solid #d8eecf; border-radius:10px;">
          <tr>
            <td style="padding:12px 16px; border-bottom:1px solid #e5ece2;">
              <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px;">Tracking ID</div>
              <div style="margin-top:3px; font-size:13px; color:#253322; font-family:monospace; word-break:break-all;">${escapeHtml(report.id)}</div>
            </td>
          </tr>
          <tr>
            <td style="padding:12px 16px;">
              <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
                <tr>
                  <td width="50%" style="vertical-align:top;">
                    <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px;">Screening Mode</div>
                    <div style="margin-top:5px;">
                      <span style="display:inline-block; padding:3px 10px; border-radius:999px; font-size:11px; font-weight:bold; ${screeningBadgeStyle}">
                        ${escapeHtml(screeningLabel)}
                      </span>
                    </div>
                  </td>
                  <td width="50%" style="vertical-align:top;">
                    <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px;">Status</div>
                    <div style="margin-top:5px; font-size:13px; font-weight:bold; color:#253322;">
                      ${escapeHtml(report.status || 'REPORTED')}${submittedAt ? `<br/><span style="font-weight:normal; font-size:11px; color:#65725e;">${escapeHtml(submittedAt)} IST</span>` : ''}
                    </div>
                  </td>
                </tr>
              </table>
            </td>
          </tr>
        </table>

        <!-- Submitted Photo & Description -->
        ${(report.description || safeImageUrl) ? `
        <div style="margin-bottom:22px; padding:14px 16px; border:1px solid #e5ece2; border-radius:10px; background:#ffffff;">
          <table role="presentation" width="100%" cellspacing="0" cellpadding="0" border="0">
            <tr>
              ${safeImageUrl ? `
              <td width="96" style="vertical-align:top; padding-right:14px;">
                <img src="${escapeHtml(safeImageUrl)}" alt="Submitted animal report photo" width="88" height="88" style="display:block; width:88px; height:88px; object-fit:cover; border-radius:8px; border:1px solid #d8eecf;" />
              </td>` : ''}
              <td style="vertical-align:top;">
                <div style="font-size:11px; font-weight:bold; color:#65725e; text-transform:uppercase; letter-spacing:0.4px; margin-bottom:4px;">Your Report Description</div>
                <div style="font-size:14px; color:#354031; line-height:1.5;">${escapeHtml(report.description || 'No description provided.')}</div>
              </td>
            </tr>
          </table>
        </div>` : ''}

        <!-- AI Visual Screening Card -->
        ${buildScreeningSectionHtml(aiData, verificationMode)}

        <!-- CTA Button -->
        <div style="text-align:center; margin:28px 0 8px;">
          <a href="${escapeHtml(trackingUrl)}" style="display:inline-block; background-color:#346c02; color:#ffffff; padding:13px 28px; text-decoration:none; border-radius:8px; font-size:15px; font-weight:bold;">
            Track Rescue Status
          </a>
        </div>
      </div>

      <!-- Footer -->
      <div style="background:#f8faf7; padding:20px 28px; border-top:1px solid #e5e5e5;">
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
  </div>`;

  return {
    subject: `Rescue Report #${shortId} Received - Furzo`,
    html,
    text: buildPlainText({ report, aiData, shortId, trackingUrl, screeningLabel, reporterName }),
  };
}

module.exports = { buildRescueReportEmail };
