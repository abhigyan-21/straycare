import React, { useEffect, useState, useRef } from 'react';
import { Bell, CheckCircle2, AlertCircle, Info, Loader2 } from 'lucide-react';
import { getToken } from 'firebase/messaging';
import { getFirebaseMessaging } from '../../services/firebase';
import apiClient from '../../services/api';
import { useAuthStore } from '../../store/authStore';
import '../../styles/user/NotificationPreferences.css';

function NotificationPreferences() {
  const { user, setUser } = useAuthStore();
  const [enabled, setEnabled] = useState(user?.pushNotificationsEnabled !== false);
  const [isLoading, setIsLoading] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [feedback, setFeedback] = useState(null); // { type: 'success' | 'error' | 'warning' | 'info', message: string }
  const lastRegisteredTokenRef = useRef(null);

  const isBrowserSupported =
    typeof window !== 'undefined' && typeof Notification !== 'undefined';
  const browserPermission = isBrowserSupported ? Notification.permission : 'unsupported';

  useEffect(() => {
    let active = true;

    const loadPreferences = async () => {
      setIsLoading(true);
      try {
        const res = await apiClient.get('/users/notification-preferences');
        if (!active) return;
        const serverEnabled = res.data?.pushNotificationsEnabled !== false;
        setEnabled(serverEnabled);
        if (user && user.pushNotificationsEnabled !== serverEnabled && typeof setUser === 'function') {
          setUser({ ...user, pushNotificationsEnabled: serverEnabled });
        }
      } catch (err) {
        if (!active) return;
        const msg = err.response?.data?.error || 'Could not load notification preferences.';
        setFeedback({ type: 'error', message: msg });
      } finally {
        if (active) setIsLoading(false);
      }
    };

    loadPreferences();
    return () => {
      active = false;
    };
    // Intentionally keyed on user.id to re-sync when switching accounts
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [user?.id]);

  const registerDeviceToken = async () => {
    const messaging = await getFirebaseMessaging();
    if (!messaging) {
      return { ok: false, reason: 'This browser does not support Firebase push notifications.' };
    }
    const token = await getToken(messaging);
    if (!token) {
      return { ok: false, reason: 'No push registration token could be retrieved.' };
    }
    if (lastRegisteredTokenRef.current !== token) {
      await apiClient.post('/users/fcm-token', { fcmToken: token });
      lastRegisteredTokenRef.current = token;
    }
    return { ok: true };
  };

  const handleToggle = async () => {
    if (isLoading || isSaving) return;
    const nextEnabled = !enabled;
    setIsSaving(true);
    setFeedback(null);

    try {
      if (nextEnabled) {
        if (!isBrowserSupported) {
          setFeedback({
            type: 'warning',
            message: 'Browser push notifications are not supported on this device or browser.',
          });
          return;
        }

        if (Notification.permission === 'denied') {
          setFeedback({
            type: 'warning',
            message:
              'Notifications are blocked in your browser settings. Allow notifications for Furzo in your browser site settings, then try again.',
          });
          return;
        }

        let permission = Notification.permission;
        if (permission === 'default') {
          permission = await Notification.requestPermission();
        }

        if (permission !== 'granted') {
          setFeedback({
            type: 'warning',
            message: 'Notification permission was not granted. Push alerts remain turned off.',
          });
          return;
        }

        // Persist preference first so token registration is permitted server-side
        await apiClient.patch('/users/notification-preferences', {
          pushNotificationsEnabled: true,
        });
        setEnabled(true);
        if (user && typeof setUser === 'function') {
          setUser({ ...user, pushNotificationsEnabled: true });
        }

        try {
          const tokenRes = await registerDeviceToken();
          if (tokenRes.ok) {
            setFeedback({
              type: 'success',
              message: 'Push notifications are enabled for rescue updates and adoption alerts.',
            });
          } else {
            setFeedback({
              type: 'warning',
              message: `Preference saved, but device registration failed: ${tokenRes.reason}`,
            });
          }
        } catch (tokenErr) {
          console.error('FCM registration error:', tokenErr);
          setFeedback({
            type: 'warning',
            message: 'Preference saved, but this browser could not register for push tokens yet.',
          });
        }
      } else {
        await apiClient.patch('/users/notification-preferences', {
          pushNotificationsEnabled: false,
        });
        lastRegisteredTokenRef.current = null;
        setEnabled(false);
        if (user && typeof setUser === 'function') {
          setUser({ ...user, pushNotificationsEnabled: false });
        }
        setFeedback({
          type: 'success',
          message:
            'Push notifications are disabled across your registered devices. Email and live tracking updates remain active.',
        });
      }
    } catch (err) {
      const msg = err.response?.data?.error || 'Could not update notification preferences. Please try again.';
      setFeedback({ type: 'error', message: msg });
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div className="profile-section fade-in">
      <h2>Notification Preferences</h2>

      <div className="notif-pref-card">
        <div className="notif-pref-row">
          <div className="notif-pref-info">
            <div className="notif-pref-icon" aria-hidden="true">
              <Bell size={20} />
            </div>
            <div className="notif-pref-text">
              <h3 className="notif-pref-heading">Push Notifications</h3>
              <p className="notif-pref-desc">
                Receive instant browser alerts for nearby rescue requests, report status updates, and adoption messages.
              </p>
            </div>
          </div>

          <button
            type="button"
            role="switch"
            aria-checked={enabled}
            aria-label="Toggle browser push notifications"
            className={`notif-toggle ${enabled ? 'is-on' : ''}`}
            disabled={isLoading || isSaving}
            onClick={handleToggle}
          >
            <span className="notif-toggle-thumb" />
          </button>
        </div>

        {(isLoading || isSaving) && (
          <div className="notif-pref-status is-info">
            <Loader2 size={16} className="spin" />
            <span>{isLoading ? 'Loading your saved preference...' : 'Saving preference...'}</span>
          </div>
        )}

        {!isLoading && !isSaving && feedback && (
          <div className={`notif-pref-status is-${feedback.type}`}>
            {feedback.type === 'success' ? (
              <CheckCircle2 size={16} />
            ) : feedback.type === 'info' ? (
              <Info size={16} />
            ) : (
              <AlertCircle size={16} />
            )}
            <span>{feedback.message}</span>
          </div>
        )}

        <p className="notif-pref-meta">
          Status: <strong>{enabled ? 'ON' : 'OFF'}</strong>
          {browserPermission === 'denied' && ' · Browser permission blocked'}
          {browserPermission === 'unsupported' && ' · Not supported on this browser'}
        </p>
      </div>
    </div>
  );
}

export default NotificationPreferences;
