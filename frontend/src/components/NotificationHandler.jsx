import { useEffect, useState, useCallback, useRef } from 'react';
import { useAuthStore } from '../store/authStore';
import { getFirebaseMessaging } from '../services/firebase';
import { getToken, onMessage } from 'firebase/messaging';
import api from '../services/api';
import { Bell, X } from 'lucide-react';
import '../styles/NotificationPrompt.css';

const NotificationHandler = () => {
  const { isLoggedIn, user } = useAuthStore();
  const [showPrompt, setShowPrompt] = useState(false);
  const lastRegisteredRef = useRef(null);

  const requestPermissionAndToken = useCallback(async () => {
    if (typeof Notification === 'undefined') return;
    if (!user?.id || user.pushNotificationsEnabled === false) return;
    try {
      const permission = await Notification.requestPermission();
      if (permission === 'granted') {
        setShowPrompt(false);
        const messaging = await getFirebaseMessaging();
        if (!messaging) return;
        const currentToken = await getToken(messaging);

        if (currentToken) {
          const dedupKey = `${user.id}:${currentToken}`;
          if (lastRegisteredRef.current === dedupKey) return;
          await api.post('/users/fcm-token', { fcmToken: currentToken });
          lastRegisteredRef.current = dedupKey;
        }
      } else {
        setShowPrompt(false);
        sessionStorage.setItem('notificationPromptDismissed', 'true');
      }
    } catch (error) {
      if (error?.response?.data?.code === 'PUSH_NOTIFICATIONS_DISABLED') {
        setShowPrompt(false);
        return;
      }
      console.error('An error occurred while retrieving token. ', error);
      setShowPrompt(false);
    }
  }, [user]);

  useEffect(() => {
    // Only handle notifications for logged-in, verified users who have NOT disabled push notifications
    if (!isLoggedIn || !user || !user.isEmailVerified) {
      lastRegisteredRef.current = null;
      return;
    }

    if (user.pushNotificationsEnabled === false) {
      // eslint-disable-next-line react-hooks/set-state-in-effect
      setShowPrompt(false);
      return;
    }

    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'default' && !sessionStorage.getItem('notificationPromptDismissed')) {
        setShowPrompt(true);
      } else if (Notification.permission === 'granted') {
        requestPermissionAndToken();
      }
    }
  }, [isLoggedIn, user, requestPermissionAndToken]);

  useEffect(() => {
    let unsubscribe = null;

    const setupMessaging = async () => {
      const messaging = await getFirebaseMessaging();
      if (!messaging) return;
      unsubscribe = onMessage(messaging, (payload) => {
        console.log('Message received in foreground: ', payload);
        alert(`${payload.notification.title}\n${payload.notification.body}`);
      });
    };
    
    setupMessaging();

    return () => {
      if (unsubscribe) {
        unsubscribe();
      }
    };
  }, []);



  const handleDismiss = () => {
    setShowPrompt(false);
    sessionStorage.setItem('notificationPromptDismissed', 'true');
  };

  if (!showPrompt) return null;

  return (
    <div className="notification-prompt-overlay">
      <div className="notification-prompt-card">
        <button className="notification-prompt-close" onClick={handleDismiss}>
          <X size={20} />
        </button>
        
        <div className="notification-prompt-icon-container">
          <Bell size={28} />
        </div>
        
        <div className="notification-prompt-content">
          <h3 className="notification-prompt-title">Stay updated on rescues</h3>
          <p className="notification-prompt-text">
            Get instant alerts for new rescue requests and updates in your area.
          </p>
          
          <div className="notification-prompt-actions">
            <button className="notification-prompt-btn-primary" onClick={requestPermissionAndToken}>
              Enable Notifications
            </button>
            <button className="notification-prompt-btn-secondary" onClick={handleDismiss}>
              Not now
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export default NotificationHandler;
