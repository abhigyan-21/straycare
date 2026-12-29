const prisma = require('../../db/prisma');

/**
 * @desc Get all pet documents for the logged-in user
 * @route GET /api/medical/documents
 * @access Private
 */
const getUserDocuments = async (req, res) => {
  try {
    const userId = req.user.id;
    const documents = await prisma.petDocument.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
    });
    res.json(documents);
  } catch (error) {
    console.error('Error fetching user documents:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

const MAX_DOC_BASE64_LENGTH = 5 * 1024 * 1024; // ~3.75 MB raw file
const MAX_DOCS_PER_USER = 25;
const ALLOWED_DOC_DATA_URL_PREFIXES = [
  'data:application/pdf;base64,',
  'data:image/jpeg;base64,',
  'data:image/png;base64,',
  'data:image/webp;base64,',
];

/**
 * @desc Upload/create a pet document (validated base64 with size & count limits)
 * @route POST /api/medical/documents
 * @access Private
 */
const uploadDocument = async (req, res) => {
  try {
    const { name, type, fileData } = req.body;
    const userId = req.user.id;

    if (!name || !type || !fileData || typeof fileData !== 'string') {
      return res.status(400).json({ error: 'Name, type, and fileData are required' });
    }

    if (fileData.length > MAX_DOC_BASE64_LENGTH) {
      return res.status(413).json({ error: 'Document exceeds maximum allowed size (3.75 MB).' });
    }

    const isAllowedPrefix = ALLOWED_DOC_DATA_URL_PREFIXES.some((prefix) => fileData.startsWith(prefix));
    if (!isAllowedPrefix) {
      return res.status(400).json({ error: 'Only PDF, JPEG, PNG, and WEBP documents are allowed.' });
    }

    const existingCount = await prisma.petDocument.count({ where: { userId } });
    if (existingCount >= MAX_DOCS_PER_USER) {
      return res.status(400).json({ error: `Document limit reached (max ${MAX_DOCS_PER_USER} documents per account).` });
    }

    const document = await prisma.petDocument.create({
      data: {
        userId,
        name: String(name).trim().slice(0, 120),
        type: String(type).trim().slice(0, 50),
        fileData,
      },
    });

    res.status(201).json(document);
  } catch (error) {
    console.error('Error uploading document:', error.message);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

/**
 * @desc Delete a pet document
 * @route DELETE /api/medical/documents/:id
 * @access Private
 */
const deleteDocument = async (req, res) => {
  try {
    const { id } = req.params;
    const userId = req.user.id;

    const document = await prisma.petDocument.findUnique({
      where: { id },
    });

    if (!document) {
      return res.status(404).json({ error: 'Document not found' });
    }

    if (document.userId !== userId) {
      return res.status(403).json({ error: 'Unauthorized to delete this document' });
    }

    await prisma.petDocument.delete({
      where: { id },
    });

    res.json({ message: 'Document deleted successfully' });
  } catch (error) {
    console.error('Error deleting document:', error);
    res.status(500).json({ error: 'Internal Server Error' });
  }
};

module.exports = {
  getUserDocuments,
  uploadDocument,
  deleteDocument,
};
