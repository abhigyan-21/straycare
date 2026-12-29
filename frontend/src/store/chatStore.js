import { create } from 'zustand';
import { persist } from 'zustand/middleware';

export const CHAT_STORAGE_KEY = 'furzo_ai_chat';
export const MAX_STORED_MESSAGES = 50;
export const MAX_CONTEXT_MESSAGES = 10;
export const MAX_MESSAGE_CHARS = 1000;
export const CHAT_TTL_MS = 7 * 24 * 60 * 60 * 1000; // 7 days

export const WELCOME_MESSAGE = {
  id: 'welcome',
  text: 'Hi, ask me your doubts, I would be happy to help you',
  sender: 'bot',
  isWelcome: true,
};

export function getChatSessionKey(user) {
  if (user && typeof user.id === 'string' && user.id.trim()) {
    return `user:${user.id.trim()}`;
  }
  return 'guest';
}

export function createMessageId(prefix = 'msg') {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function isSessionExpired(session, now = Date.now()) {
  if (!session || typeof session !== 'object') return true;
  const ts = Number(session.lastActivityAt);
  if (!Number.isFinite(ts) || ts <= 0) return true;
  return now - ts > CHAT_TTL_MS;
}

function normalizeMessageEntry(item) {
  if (!item || typeof item !== 'object') return null;
  const sender = item.sender === 'user' || item.sender === 'bot' ? item.sender : null;
  const text = typeof item.text === 'string' ? item.text : '';
  if (!sender || !text.trim()) return null;

  const entry = {
    id: typeof item.id === 'string' && item.id.trim() ? item.id : createMessageId(sender),
    sender,
    text: text.slice(0, 4000),
  };

  if (item.isWelcome) entry.isWelcome = true;
  if (item.isError) entry.isError = true;
  if (item.incomplete) entry.incomplete = true;
  if (typeof item.errorCode === 'string' && item.errorCode.trim()) {
    entry.errorCode = item.errorCode.trim().slice(0, 40);
  }
  if (typeof item.retryOfMessageId === 'string' && item.retryOfMessageId.trim()) {
    entry.retryOfMessageId = item.retryOfMessageId.trim().slice(0, 80);
  }
  if (Number.isFinite(item.retryAfterUntil) && item.retryAfterUntil > 0) {
    entry.retryAfterUntil = Number(item.retryAfterUntil);
  }

  return entry;
}

export function sanitizeStoredMessages(rawMessages) {
  if (!Array.isArray(rawMessages)) return [];
  const seen = new Set();
  const sanitized = [];

  for (const item of rawMessages) {
    const entry = normalizeMessageEntry(item);
    if (!entry || seen.has(entry.id)) continue;
    seen.add(entry.id);
    sanitized.push(entry);
  }

  return sanitized.slice(-MAX_STORED_MESSAGES);
}

function sanitizeSessions(rawSessions, now = Date.now()) {
  if (!rawSessions || typeof rawSessions !== 'object' || Array.isArray(rawSessions)) {
    return {};
  }
  const clean = {};
  for (const [key, session] of Object.entries(rawSessions)) {
    if (key !== 'guest' && !key.startsWith('user:')) continue;
    if (isSessionExpired(session, now)) continue;
    const messages = sanitizeStoredMessages(session.messages);
    if (messages.length === 0) continue;
    clean[key] = {
      messages,
      lastActivityAt: Number(session.lastActivityAt),
    };
  }
  return clean;
}

/**
 * Builds the sanitized, chronologically ordered context payload for POST /api/chat.
 * Excludes welcome messages, failed responses, incomplete streaming messages, and
 * non-user/assistant roles. Sends at most the latest 10 messages (including the
 * current user message), clipping each entry to 1000 chars.
 */
export function buildContextMessages(
  existingMessages,
  currentUserText,
  maxMessages = MAX_CONTEXT_MESSAGES,
  maxChars = MAX_MESSAGE_CHARS
) {
  const safeCurrent = typeof currentUserText === 'string' ? currentUserText.trim().slice(0, maxChars) : '';
  const history = (Array.isArray(existingMessages) ? existingMessages : [])
    .filter(
      (m) =>
        m &&
        !m.isWelcome &&
        !m.isError &&
        !m.incomplete &&
        typeof m.text === 'string' &&
        m.text.trim().length > 0
    )
    .filter((m) => m.sender === 'user' || m.sender === 'bot')
    .map((m) => ({
      role: m.sender === 'user' ? 'user' : 'assistant',
      content: m.text.trim().slice(0, maxChars),
    }))
    .filter((m) => m.content.length > 0);

  if (safeCurrent) {
    history.push({ role: 'user', content: safeCurrent });
  }

  return history.slice(-maxMessages);
}

/**
 * Parses a Retry-After HTTP header (seconds or HTTP date) into milliseconds from now.
 */
export function parseRetryAfterMs(headerValue, now = Date.now()) {
  if (!headerValue) return 0;
  const trimmed = String(headerValue).trim();
  if (!trimmed) return 0;

  if (/^\d+$/.test(trimmed)) {
    const secs = parseInt(trimmed, 10);
    return Number.isFinite(secs) && secs > 0 ? Math.min(secs * 1000, 120000) : 0;
  }

  const parsedDate = Date.parse(trimmed);
  if (Number.isFinite(parsedDate) && parsedDate > now) {
    return Math.min(parsedDate - now, 120000);
  }
  return 0;
}

export const useChatStore = create(
  persist(
    (set, get) => ({
      sessions: {},

      getSessionMessages: (sessionKey) => {
        const key = sessionKey || 'guest';
        const session = get().sessions?.[key];
        if (!session || isSessionExpired(session)) {
          return [WELCOME_MESSAGE];
        }
        return session.messages.length > 0 ? session.messages : [WELCOME_MESSAGE];
      },

      appendMessage: (sessionKey, message) => {
        const key = sessionKey || 'guest';
        if (!message || (message.sender !== 'user' && message.sender !== 'bot')) return null;

        const msg = {
          id: message.id || createMessageId(message.sender),
          sender: message.sender,
          text: typeof message.text === 'string' ? message.text : '',
          ...(message.isWelcome ? { isWelcome: true } : {}),
          ...(message.isError ? { isError: true } : {}),
          ...(message.incomplete ? { incomplete: true } : {}),
          ...(message.errorCode ? { errorCode: message.errorCode } : {}),
          ...(message.retryOfMessageId ? { retryOfMessageId: message.retryOfMessageId } : {}),
          ...(message.retryAfterUntil ? { retryAfterUntil: message.retryAfterUntil } : {}),
        };

        set((state) => {
          const prevSession = state.sessions?.[key];
          const base =
            prevSession && !isSessionExpired(prevSession)
              ? prevSession.messages
              : [WELCOME_MESSAGE];

          if (base.some((m) => m.id === msg.id)) {
            return state;
          }

          const nextMessages = [...base, msg].slice(-MAX_STORED_MESSAGES);
          return {
            sessions: {
              ...(state.sessions || {}),
              [key]: {
                messages: nextMessages,
                lastActivityAt: Date.now(),
              },
            },
          };
        });

        return msg.id;
      },

      updateMessage: (sessionKey, messageId, patch) => {
        const key = sessionKey || 'guest';
        if (!messageId || !patch || typeof patch !== 'object') return;

        set((state) => {
          const prevSession = state.sessions?.[key];
          if (!prevSession) return state;

          const idx = prevSession.messages.findIndex((m) => m.id === messageId);
          if (idx === -1) return state;

          const current = prevSession.messages[idx];
          const updated = { ...current, ...patch };

          // Remove cleared metadata keys cleanly
          if (!updated.isError) delete updated.isError;
          if (!updated.incomplete) delete updated.incomplete;
          if (!updated.errorCode) delete updated.errorCode;
          if (!updated.retryOfMessageId) delete updated.retryOfMessageId;
          if (!updated.retryAfterUntil) delete updated.retryAfterUntil;

          const nextMessages = prevSession.messages.map((m, i) => (i === idx ? updated : m));

          return {
            sessions: {
              ...(state.sessions || {}),
              [key]: {
                messages: nextMessages,
                lastActivityAt: Date.now(),
              },
            },
          };
        });
      },

      updateMessageText: (sessionKey, messageId, text) => {
        get().updateMessage(sessionKey, messageId, {
          text: typeof text === 'string' ? text : '',
        });
      },

      clearSession: (sessionKey) => {
        const key = sessionKey || 'guest';
        set((state) => {
          const next = { ...(state.sessions || {}) };
          delete next[key];
          return { sessions: next };
        });
      },

      clearUserSessions: () => {
        set((state) => {
          const next = {};
          for (const [key, session] of Object.entries(state.sessions || {})) {
            if (key === 'guest' && !isSessionExpired(session)) {
              next[key] = session;
            }
          }
          return { sessions: next };
        });
      },

      pruneExpiredSessions: (now = Date.now()) => {
        set((state) => ({
          sessions: sanitizeSessions(state.sessions, now),
        }));
      },
    }),
    {
      name: CHAT_STORAGE_KEY,
      version: 1,
      partialize: (state) => ({
        sessions: state.sessions,
      }),
      merge: (persistedState, currentState) => {
        const raw = persistedState && typeof persistedState === 'object' ? persistedState.sessions : {};
        return {
          ...currentState,
          sessions: sanitizeSessions(raw),
        };
      },
    }
  )
);
