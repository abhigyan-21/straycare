import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { Helmet } from 'react-helmet-async';
import ReactMarkdown from "react-markdown";
import { Trash2, RotateCw } from "lucide-react";
import doctorClosed from "../../assets/images/doctor-closed.webp";
import doctorOpen from "../../assets/images/doctor-open.webp";
import { useAuthStore } from "../../store/authStore";
import {
  useChatStore,
  getChatSessionKey,
  buildContextMessages,
  isSessionExpired,
  parseRetryAfterMs,
  WELCOME_MESSAGE,
  MAX_CONTEXT_MESSAGES,
  MAX_MESSAGE_CHARS,
} from "../../store/chatStore";
import "../../styles/user/Guide.css";

const API_BASE_URL = import.meta.env.VITE_API_BASE_URL || 'http://localhost:5000/api';

const TypingIndicator = () => {
  const [dotCount, setDotCount] = useState(0);

  useEffect(() => {
    const interval = setInterval(() => {
      setDotCount((prev) => (prev + 1) % 4);
    }, 400);
    return () => clearInterval(interval);
  }, []);

  return (
    <div className="message-bubble" style={{ letterSpacing: "4px", fontWeight: "bold", color: "#ccc" }}>
      <span style={{ color: dotCount >= 1 ? "black" : "inherit" }}>.</span>
      <span style={{ color: dotCount >= 2 ? "black" : "inherit" }}>.</span>
      <span style={{ color: dotCount >= 3 ? "black" : "inherit" }}>.</span>
    </div>
  );
};

function findTargetUserMessage(messages, errorMsg) {
  if (errorMsg.retryOfMessageId) {
    const idx = messages.findIndex(
      (m) => m.id === errorMsg.retryOfMessageId && m.sender === "user"
    );
    if (idx !== -1) {
      return { index: idx, message: messages[idx] };
    }
  }
  const errIdx = messages.findIndex((m) => m.id === errorMsg.id);
  for (let i = errIdx - 1; i >= 0; i -= 1) {
    if (messages[i].sender === "user") {
      return { index: i, message: messages[i] };
    }
  }
  return null;
}

function classifyClientError(error, status, payload) {
  if (status === 429) {
    return {
      errorCode: 'RATE_LIMITED',
      message: payload?.reply || 'Too many requests right now. Please wait a moment and try again.',
    };
  }
  if (status === 504 || payload?.errorCode === 'TIMEOUT') {
    return {
      errorCode: 'TIMEOUT',
      message: payload?.reply || 'The assistant took too long to respond. Please try again.',
    };
  }
  if (payload?.errorCode === 'EMPTY_RESPONSE') {
    return {
      errorCode: 'EMPTY_RESPONSE',
      message: payload?.reply || 'Could not generate a response right now. Please try again.',
    };
  }
  if (error?.name === 'TypeError' && /fetch|network/i.test(error.message || '')) {
    return {
      errorCode: 'NETWORK',
      message: 'Network error. Please check your connection and try again.',
    };
  }
  return {
    errorCode: payload?.errorCode || 'PROVIDER_UNAVAILABLE',
    message: payload?.reply || 'AI assistant is temporarily busy. Please try again shortly.',
  };
}

function Guide() {
  const user = useAuthStore((state) => state.user);
  const sessionKey = useMemo(() => getChatSessionKey(user), [user]);

  const session = useChatStore((state) => state.sessions?.[sessionKey]);
  const appendMessage = useChatStore((state) => state.appendMessage);
  const updateMessage = useChatStore((state) => state.updateMessage);
  const clearSession = useChatStore((state) => state.clearSession);
  const pruneExpiredSessions = useChatStore((state) => state.pruneExpiredSessions);

  const messages = useMemo(() => {
    if (!session || isSessionExpired(session)) return [WELCOME_MESSAGE];
    return Array.isArray(session.messages) && session.messages.length > 0
      ? session.messages
      : [WELCOME_MESSAGE];
  }, [session]);

  const hasUserMessages = messages.some((m) => m.sender === "user");

  const [inputValue, setInputValue] = useState("");
  const [isTalking, setIsTalking] = useState(false);
  const [isFetching, setIsFetching] = useState(false);
  const [retryingMsgId, setRetryingMsgId] = useState(null);
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [confirmClearFor, setConfirmClearFor] = useState(null);
  const [currentDoctorImage, setCurrentDoctorImage] = useState(doctorClosed);

  const isConfirmingClear = confirmClearFor === sessionKey && hasUserMessages;

  const messagesEndRef = useRef(null);
  const activeSessionKeyRef = useRef(sessionKey);
  const requestSeqRef = useRef(0);
  const abortControllerRef = useRef(null);
  const typingIntervalRef = useRef(null);
  const inFlightRef = useRef(false);

  const hasActiveCooldown = useMemo(
    () => messages.some((m) => m.isError && m.retryAfterUntil && m.retryAfterUntil > nowMs),
    [messages, nowMs]
  );

  // Tick every second only while a Retry-After cooldown is active
  useEffect(() => {
    if (!hasActiveCooldown) return;
    const timer = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [hasActiveCooldown]);

  const cancelActiveOperations = useCallback(() => {
    requestSeqRef.current += 1;
    inFlightRef.current = false;
    if (abortControllerRef.current) {
      abortControllerRef.current.abort();
      abortControllerRef.current = null;
    }
    if (typingIntervalRef.current) {
      clearInterval(typingIntervalRef.current);
      typingIntervalRef.current = null;
    }
    setIsFetching(false);
    setIsTalking(false);
    setRetryingMsgId(null);
  }, []);

  // Prune expired conversations on mount
  useEffect(() => {
    pruneExpiredSessions();
  }, [pruneExpiredSessions]);

  // Cancel any in-flight request or typing interval when account/session changes
  useEffect(() => {
    const prevKey = activeSessionKeyRef.current;
    activeSessionKeyRef.current = sessionKey;
    if (prevKey !== sessionKey) {
      cancelActiveOperations();
    }
  }, [sessionKey, cancelActiveOperations]);

  useEffect(() => {
    return () => {
      requestSeqRef.current += 1;
      inFlightRef.current = false;
      if (abortControllerRef.current) {
        abortControllerRef.current.abort();
        abortControllerRef.current = null;
      }
      if (typingIntervalRef.current) {
        clearInterval(typingIntervalRef.current);
        typingIntervalRef.current = null;
      }
    };
  }, []);

  // Auto-scroll to bottom of chat
  useEffect(() => {
    messagesEndRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [messages, isFetching]);

  // Handle the talking animation loop
  useEffect(() => {
    if (!isTalking) {
      setCurrentDoctorImage(doctorClosed);
      return;
    }
    const interval = setInterval(() => {
      setCurrentDoctorImage((prev) => (prev === doctorClosed ? doctorOpen : doctorClosed));
    }, 200);
    return () => clearInterval(interval);
  }, [isTalking]);

  const streamSuccessReply = useCallback(
    (fullResponse, targetSessionKey, targetSeq, replaceMessageId = null) => {
      if (
        requestSeqRef.current !== targetSeq ||
        activeSessionKeyRef.current !== targetSessionKey
      ) {
        return;
      }

      setIsFetching(false);
      setRetryingMsgId(null);
      setIsTalking(true);

      const safeReply = fullResponse.trim();
      const words = safeReply.split(" ");

      let botMsgId = replaceMessageId;
      if (botMsgId) {
        updateMessage(targetSessionKey, botMsgId, {
          text: words[0] || safeReply,
          isError: false,
          errorCode: null,
          retryOfMessageId: null,
          retryAfterUntil: null,
          incomplete: words.length > 1,
        });
      } else {
        botMsgId = appendMessage(targetSessionKey, {
          text: words[0] || safeReply,
          sender: "bot",
          incomplete: words.length > 1,
        });
      }

      if (!botMsgId || words.length <= 1) {
        setIsTalking(false);
        inFlightRef.current = false;
        return;
      }

      let currentWordIndex = 1;
      if (typingIntervalRef.current) clearInterval(typingIntervalRef.current);

      typingIntervalRef.current = setInterval(() => {
        if (
          requestSeqRef.current !== targetSeq ||
          activeSessionKeyRef.current !== targetSessionKey
        ) {
          clearInterval(typingIntervalRef.current);
          typingIntervalRef.current = null;
          return;
        }

        if (currentWordIndex < words.length) {
          const partial = words.slice(0, currentWordIndex + 1).join(" ");
          const isFinal = currentWordIndex === words.length - 1;
          updateMessage(targetSessionKey, botMsgId, {
            text: partial,
            incomplete: !isFinal,
          });
          currentWordIndex += 1;
        } else {
          updateMessage(targetSessionKey, botMsgId, { incomplete: false });
          clearInterval(typingIntervalRef.current);
          typingIntervalRef.current = null;
          setIsTalking(false);
          inFlightRef.current = false;
        }
      }, 60);
    },
    [appendMessage, updateMessage]
  );

  const showErrorBubble = useCallback(
    (
      { message, errorCode, retryOfMessageId, retryAfterUntil },
      targetSessionKey,
      targetSeq,
      replaceMessageId = null
    ) => {
      if (
        requestSeqRef.current !== targetSeq ||
        activeSessionKeyRef.current !== targetSessionKey
      ) {
        return;
      }

      const errorPayload = {
        text: message,
        isError: true,
        incomplete: false,
        errorCode,
        retryOfMessageId: retryOfMessageId || null,
        retryAfterUntil: retryAfterUntil || null,
      };

      if (replaceMessageId) {
        updateMessage(targetSessionKey, replaceMessageId, errorPayload);
      } else {
        appendMessage(targetSessionKey, { sender: "bot", ...errorPayload });
      }

      setNowMs(Date.now());
      setIsFetching(false);
      setIsTalking(false);
      setRetryingMsgId(null);
      inFlightRef.current = false;
    },
    [appendMessage, updateMessage]
  );

  const executeChatRequest = useCallback(
    async ({ apiMessages, targetSessionKey, targetSeq, userMessageId, replaceMessageId = null }) => {
      const controller = new AbortController();
      abortControllerRef.current = controller;

      try {
        const response = await fetch(`${API_BASE_URL}/chat`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ messages: apiMessages }),
          signal: controller.signal,
        });

        let data = null;
        try {
          data = await response.json();
        } catch {
          data = null;
        }

        if (!response.ok) {
          const retryAfterMs = parseRetryAfterMs(response.headers.get("Retry-After"));
          const classified = classifyClientError(null, response.status, data);
          showErrorBubble(
            {
              message: classified.message,
              errorCode: classified.errorCode,
              retryOfMessageId: userMessageId,
              retryAfterUntil: retryAfterMs > 0 ? Date.now() + retryAfterMs : null,
            },
            targetSessionKey,
            targetSeq,
            replaceMessageId
          );
          return;
        }

        const reply = typeof data?.reply === "string" ? data.reply.trim() : "";
        if (!reply) {
          showErrorBubble(
            {
              message: "Could not generate a response right now. Please try again.",
              errorCode: "EMPTY_RESPONSE",
              retryOfMessageId: userMessageId,
              retryAfterUntil: null,
            },
            targetSessionKey,
            targetSeq,
            replaceMessageId
          );
          return;
        }

        streamSuccessReply(reply, targetSessionKey, targetSeq, replaceMessageId);
      } catch (error) {
        if (error?.name === "AbortError") return;
        const classified = classifyClientError(error, null, null);
        console.error("API fetch failed:", error);
        showErrorBubble(
          {
            message: classified.message,
            errorCode: classified.errorCode,
            retryOfMessageId: userMessageId,
            retryAfterUntil: null,
          },
          targetSessionKey,
          targetSeq,
          replaceMessageId
        );
      } finally {
        if (abortControllerRef.current === controller) {
          abortControllerRef.current = null;
        }
      }
    },
    [showErrorBubble, streamSuccessReply]
  );

  const handleClearConversation = () => {
    cancelActiveOperations();
    clearSession(sessionKey);
    setConfirmClearFor(null);
    setInputValue("");
  };

  const handleSendMessage = async (e) => {
    e.preventDefault();
    const userMessage = inputValue.trim().slice(0, MAX_MESSAGE_CHARS);
    if (!userMessage || isTalking || isFetching || retryingMsgId || inFlightRef.current) return;

    const targetSessionKey = sessionKey;
    const targetSeq = ++requestSeqRef.current;
    inFlightRef.current = true;
    setConfirmClearFor(null);

    const apiMessages = buildContextMessages(
      messages,
      userMessage,
      MAX_CONTEXT_MESSAGES,
      MAX_MESSAGE_CHARS
    );

    const userMsgId = appendMessage(targetSessionKey, { text: userMessage, sender: "user" });
    setInputValue("");
    setIsFetching(true);
    setIsTalking(false);

    const lowerMessage = userMessage.toLowerCase();
    if (lowerMessage.includes("how to report")) {
      streamSuccessReply(
        "Go to Emergency → upload image → add location → submit.",
        targetSessionKey,
        targetSeq
      );
      return;
    }
    if (lowerMessage.includes("emergency") || lowerMessage.includes("injured")) {
      streamSuccessReply(
        "Approach carefully, avoid sudden movement, and contact nearest vet immediately.",
        targetSessionKey,
        targetSeq
      );
      return;
    }

    await executeChatRequest({
      apiMessages,
      targetSessionKey,
      targetSeq,
      userMessageId: userMsgId,
    });
  };

  const handleRetryMessage = async (errorMsg) => {
    if (!errorMsg || isTalking || isFetching || retryingMsgId || inFlightRef.current) return;
    if (errorMsg.retryAfterUntil && errorMsg.retryAfterUntil > Date.now()) return;

    const targetUser = findTargetUserMessage(messages, errorMsg);
    if (!targetUser) return;

    const targetSessionKey = sessionKey;
    const targetSeq = ++requestSeqRef.current;
    inFlightRef.current = true;
    setRetryingMsgId(errorMsg.id);
    setIsFetching(false);
    setIsTalking(false);

    // Build context strictly up to and including the original user message (no duplicates, no failed bubbles)
    const priorMessages = messages.slice(0, targetUser.index);
    const apiMessages = buildContextMessages(
      priorMessages,
      targetUser.message.text,
      MAX_CONTEXT_MESSAGES,
      MAX_MESSAGE_CHARS
    );

    await executeChatRequest({
      apiMessages,
      targetSessionKey,
      targetSeq,
      userMessageId: targetUser.message.id,
      replaceMessageId: errorMsg.id,
    });
  };

  const isBusy = isTalking || isFetching || Boolean(retryingMsgId);

  return (
    <>
      <Helmet>
        <title>Furzo - AI Pet Guide</title>
        <meta name="description" content="Chat with Furzo's AI-powered pet guide for animal care advice, first-aid tips, and rescue guidance." />
        <meta property="og:title" content="Furzo - AI Pet Guide" />
        <meta property="og:description" content="Chat with Furzo's AI-powered pet guide for animal care advice, first-aid tips, and rescue guidance." />
        <meta property="og:image" content="https://Furzo.vercel.app/FurzoBanner.jpg" />
        <meta property="og:url" content="https://Furzo.vercel.app/guide" />
        <meta property="og:type" content="website" />
        <meta name="twitter:card" content="summary_large_image" />
        <meta name="twitter:title" content="Furzo - AI Pet Guide" />
        <meta name="twitter:description" content="Chat with Furzo's AI-powered pet guide for animal care advice, first-aid tips, and rescue guidance." />
        <meta name="twitter:image" content="https://Furzo.vercel.app/FurzoBanner.jpg" />
      </Helmet>
      <div className="guide-page">
        <div className="guide-container">

          {/* Character Image Section */}
          <div className="character-section">
            <img
              src={currentDoctorImage}
              alt="Doctor Guide"
              className="character-image"
            />
          </div>

          {/* Chat UI Section */}
          <div className="chat-section">
            <div className="chat-toolbar">
              <span className="chat-toolbar-label">
                {user?.id ? "Furzo Guide" : "Furzo Guide (Guest)"}
              </span>
              {hasUserMessages && (
                isConfirmingClear ? (
                  <div className="chat-clear-confirm">
                    <span>Clear chat?</span>
                    <button
                      type="button"
                      className="chat-clear-confirm-btn"
                      onClick={handleClearConversation}
                    >
                      Clear
                    </button>
                    <button
                      type="button"
                      className="chat-clear-cancel-btn"
                      onClick={() => setConfirmClearFor(null)}
                    >
                      Cancel
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    className="chat-clear-btn"
                    onClick={() => setConfirmClearFor(sessionKey)}
                    aria-label="Clear conversation"
                  >
                    <Trash2 size={14} />
                    <span>New Chat</span>
                  </button>
                )
              )}
            </div>

            <div className="chat-history">
              {messages.map((msg) => {
                const isRetryingThis = retryingMsgId === msg.id;
                const cooldownSecs =
                  msg.isError && msg.retryAfterUntil && msg.retryAfterUntil > nowMs
                    ? Math.ceil((msg.retryAfterUntil - nowMs) / 1000)
                    : 0;
                const canRetry =
                  msg.isError &&
                  Boolean(findTargetUserMessage(messages, msg)) &&
                  !isBusy &&
                  cooldownSecs === 0;

                return (
                  <div key={msg.id} className={`chat-message ${msg.sender}`}>
                    <div className={`message-bubble ${msg.isError ? "is-error" : ""}`}>
                      {msg.sender === "bot" ? (
                        <ReactMarkdown>{msg.text}</ReactMarkdown>
                      ) : (
                        msg.text
                      )}
                      {msg.isError && (
                        <div className="chat-retry-row">
                          <button
                            type="button"
                            className="chat-retry-btn"
                            disabled={!canRetry}
                            onClick={() => handleRetryMessage(msg)}
                          >
                            <RotateCw
                              size={13}
                              className={isRetryingThis ? "chat-retry-spin" : ""}
                            />
                            <span>
                              {isRetryingThis
                                ? "Retrying..."
                                : cooldownSecs > 0
                                  ? `Retry in ${cooldownSecs}s`
                                  : "Retry"}
                            </span>
                          </button>
                        </div>
                      )}
                    </div>
                  </div>
                );
              })}
              {isFetching && (
                <div className="chat-message bot">
                  <TypingIndicator />
                </div>
              )}
              <div ref={messagesEndRef} />
            </div>

            <form className="chat-input-container" onSubmit={handleSendMessage}>
              <input
                type="text"
                className="chat-input"
                placeholder="Ask me something..."
                value={inputValue}
                maxLength={MAX_MESSAGE_CHARS}
                onChange={(e) => setInputValue(e.target.value)}
                disabled={isBusy}
              />
              <button
                type="submit"
                className="chat-send-btn"
                disabled={isBusy || !inputValue.trim()}
              >
                Send
              </button>
            </form>
          </div>

        </div>
      </div>
    </>
  );
}

export default Guide;
