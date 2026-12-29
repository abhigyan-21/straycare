const express = require('express');
const router = express.Router();
const chatController = require('./chat.controller');
const { chatIpLimiter, chatGlobalLimiter } = require('../../utils/rateLimiters');

router.post('/', chatGlobalLimiter, chatIpLimiter, chatController.handleChatRequest);

module.exports = router;
