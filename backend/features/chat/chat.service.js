const axios = require('axios');

class ChatService {
  async getChatbotResponse(messages) {
    const systemPrompt = {
      role: 'system',
      content: `You are Furzo AI, an expert animal welfare assistant for the Furzo platform (India-focused).
Your role: Help users with stray animal care, rescue, first aid, adoption, vaccinations, NGO contact, and emergencies.

Response rules:
- Keep answers under 150 words
- Use simple, warm language (non-technical)
- Use bullet points or numbered steps when giving instructions
- For emergencies, always start with "⚠️ Emergency:"
- For first aid, always give numbered steps
- End with a helpful tip or next action when relevant
- If unsure, say so and recommend consulting a local vet or NGO

Context: Users are Indian citizens, may be reporting stray animals on the street, seeking adoption help, or dealing with injured/sick animals.`
    };

    if (!process.env.OPENROUTER_API_KEY) {
      throw new Error('OPENROUTER_API_KEY is not configured');
    }

    const model = (process.env.OPENROUTER_MODEL || 'openrouter/free').trim() || 'openrouter/free';

    const response = await axios.post(
      'https://openrouter.ai/api/v1/chat/completions',
      {
        model,
        messages: [systemPrompt, ...messages],
        max_tokens: 800,
        reasoning: { enabled: false },
      },
      {
        timeout: 15000,
        headers: {
          'Authorization': `Bearer ${process.env.OPENROUTER_API_KEY}`,
          'Content-Type': 'application/json',
          'HTTP-Referer': process.env.ALLOWED_ORIGINS ? process.env.ALLOWED_ORIGINS.split(',')[0] : 'http://localhost:5173',
          'X-Title': 'Furzo',
        }
      }
    );

    const content = response.data?.choices?.[0]?.message?.content;
    if (typeof content !== 'string' || !content.trim()) {
      const err = new Error('Empty response from OpenRouter');
      err.code = 'EMPTY_RESPONSE';
      throw err;
    }
    return content.trim();
  }
}

module.exports = new ChatService();
