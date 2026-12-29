import React, { useEffect, useState, useRef, useMemo, useCallback } from 'react';
import { useNavigate, useLocation } from 'react-router-dom';
import axios from 'axios';
import io from 'socket.io-client';
import { X, ChevronRight, PawPrint } from 'lucide-react';
import { useRescueStore, isReportActive } from '../store/rescueStore';
import { useAuthStore } from '../store/authStore';
import apiClient from '../services/api';
import { fetchOsrmRoute, normalizeCoords } from '../utils/mapHelpers';
import '../styles/FloatingRescueButton.css';
import ambulanceImg from '../assets/images/ambulance.webp';

const SOCKET_URL =
  import.meta.env.VITE_SOCKET_URL ||
  import.meta.env.VITE_API_BASE_URL?.replace('/api', '') ||
  'http://localhost:5000';

const STATUS_META = {
  REPORTED: { label: 'Assigning Rescuer', className: 'status-reported' },
  ASSIGNED: { label: 'Rescuer On The Way', className: 'status-assigned' },
  RESCUED: { label: 'Heading to Clinic', className: 'status-rescued' },
};

function getCurrentTrackedReportId(pathname) {
  const liveMatch = pathname.match(/^\/live-track\/([^/]+)/);
  if (liveMatch) return decodeURIComponent(liveMatch[1]);
  const navMatch = pathname.match(/^\/rescuer\/nav\/([^/]+)/);
  if (navMatch) return decodeURIComponent(navMatch[1]);
  return null;
}

const FloatingRescueButton = () => {
  const activeRescues = useRescueStore((state) => state.activeRescues);
  const setActiveRescues = useRescueStore((state) => state.setActiveRescues);
  const upsertActiveRescue = useRescueStore((state) => state.upsertActiveRescue);
  const removeActiveRescue = useRescueStore((state) => state.removeActiveRescue);
  const updateRescueEta = useRescueStore((state) => state.updateRescueEta);
  const clearCache = useRescueStore((state) => state.clearCache);

  const { user, isLoggedIn, token } = useAuthStore();
  const navigate = useNavigate();
  const location = useLocation();

  const [pickerPathname, setPickerPathname] = useState(null);
  const isPickerOpen = pickerPathname === location.pathname;
  const wrapperRef = useRef(null);
  const socketRef = useRef(null);
  const joinedRoomsRef = useRef(new Set());
  const etaFetchedRef = useRef(new Set());

  const isRescuerMode = user?.role === 'RESCUER' || user?.role === 'ADMIN';
  const mode = isRescuerMode ? 'rescuer' : 'user';

  const syncActiveRescues = useCallback(
    async (signal) => {
      if (!isLoggedIn || !user) return;
      try {
        let reports = [];
        if (isRescuerMode) {
          const response = await apiClient.get('/reports', { signal });
          reports = (Array.isArray(response.data) ? response.data : []).filter(
            (r) => r.assignedRescuerId === user.id && isReportActive(r, 'rescuer')
          );
        } else {
          const response = await apiClient.get('/reports/my-reports', { signal });
          reports = (Array.isArray(response.data) ? response.data : []).filter((r) =>
            isReportActive(r, 'user')
          );
        }

        setActiveRescues(reports, mode);

        // Compute ETA for active reports that have valid live + report coords (once per pair/sync)
        for (const r of reports.slice(0, 3)) {
          const start = normalizeCoords(r.rescuerLat, r.rescuerLng);
          const end = normalizeCoords(r.locationLat, r.locationLng);
          if (!start || !end) continue;

          const key = `${r.id}:${start[0].toFixed(3)},${start[1].toFixed(3)}`;
          if (etaFetchedRef.current.has(key)) continue;
          etaFetchedRef.current.add(key);

          const result = await fetchOsrmRoute(start, end, { timeoutMs: 6000, signal });
          if (result?.durationMins) {
            updateRescueEta(result.durationMins, r.id);
          }
        }
      } catch (err) {
        if (axios.isCancel(err) || err.code === 'ERR_CANCELED') return;
        console.error('Failed to sync active rescues:', err);
      }
    },
    [isLoggedIn, user, isRescuerMode, mode, setActiveRescues, updateRescueEta]
  );

  // Sync on login/mount + lightweight periodic refresh
  useEffect(() => {
    if (!isLoggedIn || !user) {
      clearCache();
      return;
    }

    const controller = new AbortController();
    syncActiveRescues(controller.signal);
    const intervalId = setInterval(() => {
      syncActiveRescues(controller.signal);
    }, 30000);

    return () => {
      clearInterval(intervalId);
      controller.abort();
    };
  }, [isLoggedIn, user, syncActiveRescues, clearCache]);

  // Real-time Socket.io sync (single connection, re-syncs on reconnect)
  useEffect(() => {
    if (!isLoggedIn || !user) return;

    const socket = io(SOCKET_URL, {
      auth: token ? { token } : undefined,
      transports: ['websocket', 'polling'],
    });
    socketRef.current = socket;
    const joinedRooms = joinedRoomsRef.current;
    joinedRooms.clear();

    const handleConnect = () => {
      // Refresh authoritative state after initial connect or reconnect
      syncActiveRescues();
      const currentList = useRescueStore.getState().activeRescues || [];
      for (const item of currentList) {
        socket.emit('join-track', item.id);
        joinedRooms.add(item.id);
      }
    };

    const handleReportUpdated = (updatedReport) => {
      if (!updatedReport?.id) return;
      const relevant = isRescuerMode
        ? updatedReport.assignedRescuerId === user.id
        : updatedReport.reporterId === user.id ||
          (useRescueStore.getState().activeRescues || []).some((r) => r.id === updatedReport.id);
      if (!relevant) return;

      if (isReportActive(updatedReport, mode)) {
        upsertActiveRescue(updatedReport, mode);
      } else {
        removeActiveRescue(updatedReport.id);
      }
    };

    const handleLocationUpdated = (payload) => {
      if (!payload?.status) return;
      const nextStatus = String(payload.status).toUpperCase();
      if (['TREATED', 'ADOPTED', 'CANCELLED'].includes(nextStatus)) {
        syncActiveRescues();
      }
    };

    socket.on('connect', handleConnect);
    socket.on('report-updated', handleReportUpdated);
    socket.on('location-updated', handleLocationUpdated);

    return () => {
      socket.off('connect', handleConnect);
      socket.off('report-updated', handleReportUpdated);
      socket.off('location-updated', handleLocationUpdated);
      socket.disconnect();
      socketRef.current = null;
      joinedRooms.clear();
    };
  }, [isLoggedIn, user, token, isRescuerMode, mode, syncActiveRescues, upsertActiveRescue, removeActiveRescue]);

  // Join newly added active report rooms on the existing socket
  useEffect(() => {
    const socket = socketRef.current;
    if (!socket || !socket.connected) return;
    for (const item of activeRescues) {
      if (!joinedRoomsRef.current.has(item.id)) {
        socket.emit('join-track', item.id);
        joinedRoomsRef.current.add(item.id);
      }
    }
  }, [activeRescues]);

  // Close picker on outside click or Escape
  useEffect(() => {
    if (!isPickerOpen) return;
    const handleOutsideClick = (event) => {
      if (wrapperRef.current && !wrapperRef.current.contains(event.target)) {
        setPickerPathname(null);
      }
    };
    const handleKeyDown = (event) => {
      if (event.key === 'Escape') setPickerPathname(null);
    };
    document.addEventListener('mousedown', handleOutsideClick);
    document.addEventListener('keydown', handleKeyDown);
    return () => {
      document.removeEventListener('mousedown', handleOutsideClick);
      document.removeEventListener('keydown', handleKeyDown);
    };
  }, [isPickerOpen]);

  const currentTrackedId = useMemo(
    () => getCurrentTrackedReportId(location.pathname),
    [location.pathname]
  );

  // Exclude the currently viewed report page, while keeping other active reports accessible
  const visibleRescues = useMemo(() => {
    if (!Array.isArray(activeRescues)) return [];
    if (!currentTrackedId) return activeRescues;
    return activeRescues.filter((item) => item.id !== currentTrackedId);
  }, [activeRescues, currentTrackedId]);

  if (!isLoggedIn || visibleRescues.length === 0) return null;

  const isMultiple = visibleRescues.length > 1;
  const primary = visibleRescues[0];
  const primaryStatusMeta = STATUS_META[primary.status] || STATUS_META.REPORTED;

  const navigateToReport = (report) => {
    const targetPath =
      report.mode === 'rescuer'
        ? `/rescuer/nav/${encodeURIComponent(report.id)}`
        : `/live-track/${encodeURIComponent(report.id)}`;
    setPickerPathname(null);
    navigate(targetPath);
  };

  const handlePrimaryClick = () => {
    if (isMultiple) {
      setPickerPathname((prev) => (prev === location.pathname ? null : location.pathname));
      return;
    }
    navigateToReport(primary);
  };

  const headlineText = isMultiple
    ? `${visibleRescues.length} Active Rescues`
    : primary.eta
      ? `${primary.eta} mins away`
      : primaryStatusMeta.label;

  const subText = isMultiple
    ? 'Tap to choose report'
    : primary.eta
      ? 'from destination'
      : 'Tap to track live';

  return (
    <div className="rescue-floating-wrapper" ref={wrapperRef}>
      {isPickerOpen && isMultiple && (
        <div
          className="rescue-picker-popup"
          role="dialog"
          aria-label="Select an active rescue report to track"
        >
          <div className="rescue-picker-header">
            <span>Active Rescues ({visibleRescues.length})</span>
            <button
              type="button"
              className="rescue-picker-close"
              onClick={() => setPickerPathname(null)}
              aria-label="Close active rescues list"
            >
              <X size={16} />
            </button>
          </div>
          <div className="rescue-picker-list">
            {visibleRescues.map((report) => {
              const meta = STATUS_META[report.status] || STATUS_META.REPORTED;
              return (
                <button
                  type="button"
                  key={report.id}
                  className="rescue-picker-item"
                  onClick={() => navigateToReport(report)}
                >
                  <div className="rescue-picker-thumb">
                    {report.imageUrl ? (
                      <img src={report.imageUrl} alt="Reported animal" />
                    ) : (
                      <PawPrint size={18} />
                    )}
                  </div>
                  <div className="rescue-picker-info">
                    <span className="rescue-picker-desc">{report.description}</span>
                    <div className="rescue-picker-meta">
                      <span className={`rescue-picker-badge ${meta.className}`}>
                        {meta.label}
                      </span>
                      {report.eta ? (
                        <span className="rescue-picker-eta">{report.eta}m</span>
                      ) : null}
                    </div>
                  </div>
                  <ChevronRight size={16} className="rescue-picker-arrow" />
                </button>
              );
            })}
          </div>
        </div>
      )}

      <button
        type="button"
        className="rescue-floating-container"
        onClick={handlePrimaryClick}
        aria-expanded={isMultiple ? isPickerOpen : undefined}
        aria-label={isMultiple ? `View ${visibleRescues.length} active rescues` : 'Track active rescue'}
      >
        <div className="rescue-pill">
          <div className="rescue-text-section">
            <span className="rescue-eta">{headlineText}</span>
            <span className="rescue-destination">{subText}</span>
          </div>
          <div className="rescue-icon-circle pulsing">
            {isMultiple && (
              <span className="rescue-count-badge">{visibleRescues.length}</span>
            )}
            <div className="white-inner-circle">
              <img src={ambulanceImg} alt="Ambulance" className="ambulance-icon-small" />
            </div>
          </div>
        </div>
      </button>
    </div>
  );
};

export default FloatingRescueButton;
