const chatService = require('./chat.service');

const MAX_MESSAGES = 10;
const MAX_MESSAGE_CHARS = 1000;
const ALLOWED_ROLES = new Set(['user', 'assistant']);

/**
 * @desc Handle guest/authenticated user chat request with AI chatbot
 * @route POST /api/chat
 * @access Public (IP rate-limited & input-validated)
 */
const handleChatRequest = async (req, res) => {
  try {
    const { messages } = req.body;

    if (!messages || !Array.isArray(messages) || messages.length === 0) {
      return res.status(400).json({ error: 'Messages array is required' });
    }

    if (messages.length > MAX_MESSAGES) {
      return res.status(400).json({ error: `Conversation exceeds maximum of ${MAX_MESSAGES} messages.` });
    }

    // Sanitize messages: reject privileged 'system' role injection and enforce length caps
    const sanitizedMessages = [];
    for (const msg of messages) {
      if (!msg || typeof msg !== 'object') {
        return res.status(400).json({ error: 'Each message must be an object with role and content.' });
      }
      const role = String(msg.role || '').toLowerCase();
      if (!ALLOWED_ROLES.has(role)) {
        return res.status(400).json({ error: 'Invalid message role.' });
      }
      const content = typeof msg.content === 'string' ? msg.content.trim() : '';
      if (!content || content.length > MAX_MESSAGE_CHARS) {
        return res.status(400).json({ error: `Each message must be between 1 and ${MAX_MESSAGE_CHARS} characters.` });
      }
      sanitizedMessages.push({ role, content });
    }

    const reply = await chatService.getChatbotResponse(sanitizedMessages);
    res.json({ reply });
  } catch (error) {
    const status = error.response?.status;
    console.error('Error hitting OpenRouter API:', error.code || status || error.message);

    if (error.code === 'ECONNABORTED' || error.code === 'ETIMEDOUT') {
      return res.status(504).json({
        errorCode: 'TIMEOUT',
        reply: 'The assistant took too long to respond. Please try again.',
      });
    }

    if (status === 429) {
      const retryAfter = error.response?.headers?.['retry-after'];
      if (retryAfter !== undefined && retryAfter !== null) {
        res.set('Retry-After', String(retryAfter));
      }
      return res.status(429).json({
        errorCode: 'RATE_LIMITED',
        reply: 'Too many requests right now. Please wait a moment and try again.',
      });
    }

    if (error.code === 'EMPTY_RESPONSE') {
      return res.status(502).json({
        errorCode: 'EMPTY_RESPONSE',
        reply: 'Could not generate a response right now. Please try again.',
      });
    }

    res.status(503).json({
      errorCode: 'PROVIDER_UNAVAILABLE',
      reply: 'AI assistant is temporarily busy. Please try again shortly.',
    });
  }
};

module.exports = {
  handleChatRequest,
};
