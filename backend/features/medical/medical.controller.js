const prisma = require('../../db/prisma');
const { isAdmin, isPartnerStaff, isAuthorizedReportParticipant } = require('../../utils/serializers');

/**
 * @desc Create a medical record for a stray
 * @route POST /api/medical
 * @access Private (Vet/NGO/Admin)
 */
const createMedicalRecord = async (req, res) => {
  try {
    const { reportId, diagnosis, treatment } = req.body;
    const vetId = req.user.id;
    const serverPartnerId = req.user.partnerId;

    if (!reportId) {
      return res.status(400).json({ error: 'Report ID is required' });
    }

    const report = await prisma.animalReport.findUnique({
      where: { id: reportId },
      select: { id: true, assignedPartnerId: true },
    });
    if (!report) {
      return res.status(404).json({ error: 'Animal report not found' });
    }

    // Derive partnerId strictly from authenticated server-side user data
    const effectivePartnerId = isAdmin(req.user)
      ? (req.body.partnerId || report.assignedPartnerId || serverPartnerId)
      : serverPartnerId;

    if (!effectivePartnerId) {
      return res.status(403).json({ error: 'Forbidden: You must belong to a partner clinic or NGO' });
    }

    if (!isAdmin(req.user) && report.assignedPartnerId && report.assignedPartnerId !== serverPartnerId) {
      return res.status(403).json({ error: 'Forbidden: Report belongs to another partner' });
    }

    const medicalRecord = await prisma.medicalRecord.create({
      data: {
        reportId,
        vetId,
        partnerId: effectivePartnerId,
        diagnosis: diagnosis ? String(diagnosis).slice(0, 5000) : null,
        treatment: treatment ? String(treatment).slice(0, 5000) : null,
      },
    });

    res.status(201).json(medicalRecord);
  } catch (error) {
    console.error('Error creating medical record:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Get medical records for a specific report
 * @route GET /api/medical/report/:reportId
 * @access Private (Authorized rescue participants / Admin)
 */
const getRecordsByReport = async (req, res) => {
  try {
    const { reportId } = req.params;
    const report = await prisma.animalReport.findUnique({
      where: { id: reportId },
      select: { id: true, reporterId: true, assignedRescuerId: true, assignedPartnerId: true },
    });
    if (!report) {
      return res.status(404).json({ error: 'Report not found' });
    }

    if (!isAuthorizedReportParticipant(req.user, report)) {
      return res.status(403).json({ error: 'Forbidden: Not authorized to view these medical records' });
    }

    const records = await prisma.medicalRecord.findMany({
      where: { reportId },
      include: {
        vet: { select: { name: true } },
        partner: { select: { name: true } },
      },
      orderBy: { createdAt: 'desc' },
    });

    res.json(records);
  } catch (error) {
    console.error('Error fetching medical records:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Update a medical record
 * @route PATCH /api/medical/:id
 * @access Private (Owning partner staff or Admin)
 */
const updateMedicalRecord = async (req, res) => {
  try {
    const { id } = req.params;
    const { diagnosis, treatment } = req.body;

    const existing = await prisma.medicalRecord.findUnique({
      where: { id },
      select: { id: true, vetId: true, partnerId: true },
    });
    if (!existing) {
      return res.status(404).json({ error: 'Medical record not found' });
    }

    const canEdit =
      isAdmin(req.user) ||
      existing.vetId === req.user.id ||
      (isPartnerStaff(req.user) && existing.partnerId === req.user.partnerId);

    if (!canEdit) {
      return res.status(403).json({ error: 'Forbidden: Not authorized to update this medical record' });
    }

    const data = {};
    if (diagnosis !== undefined) data.diagnosis = diagnosis === null ? null : String(diagnosis).slice(0, 5000);
    if (treatment !== undefined) data.treatment = treatment === null ? null : String(treatment).slice(0, 5000);

    const medicalRecord = await prisma.medicalRecord.update({
      where: { id },
      data,
    });

    res.json(medicalRecord);
  } catch (error) {
    console.error('Error updating medical record:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  createMedicalRecord,
  getRecordsByReport,
  updateMedicalRecord,
};
