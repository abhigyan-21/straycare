import { create } from 'zustand';
import { persist } from 'zustand/middleware';

const USER_ACTIVE_STATUSES = new Set(['REPORTED', 'ASSIGNED', 'RESCUED']);

export function isReportActive(report, mode = 'user') {
  if (!report || !report.id) return false;
  const status = String(report.status || '').toUpperCase();
  if (mode === 'rescuer') {
    return status === 'ASSIGNED' || (status === 'RESCUED' && Boolean(report.rescuePhase));
  }
  return USER_ACTIVE_STATUSES.has(status);
}

function normalizeActiveEntry(report, mode = 'user', existingEta = null) {
  const imageUrl =
    report.imageUrl ||
    (Array.isArray(report.mediaUrls) && report.mediaUrls[0] ? report.mediaUrls[0] : null);

  return {
    id: report.id,
    reportId: report.id,
    mode,
    status: String(report.status || 'REPORTED').toUpperCase(),
    rescuePhase: report.rescuePhase || null,
    description: report.description || 'Animal rescue report',
    imageUrl,
    createdAt: report.createdAt || null,
    locationLat: report.locationLat ?? null,
    locationLng: report.locationLng ?? null,
    rescuerLat: report.rescuerLat ?? null,
    rescuerLng: report.rescuerLng ?? null,
    eta: report.eta ?? existingEta ?? null,
  };
}

function derivePrimaryActiveRescue(list) {
  if (!Array.isArray(list) || list.length === 0) {
    return {
      isActive: false,
      reportId: null,
      mode: null,
      eta: null,
    };
  }
  const first = list[0];
  return {
    isActive: true,
    reportId: first.id,
    mode: first.mode,
    eta: first.eta ?? null,
  };
}

export const useRescueStore = create(
  persist(
    (set) => ({
      activeRescue: {
        isActive: false,
        reportId: null,
        mode: null, // 'user' or 'rescuer'
        eta: null,
      },
      activeRescues: [],

      setActiveRescues: (reports, mode = 'user') =>
        set((state) => {
          const existingById = new Map(
            (state.activeRescues || []).map((entry) => [entry.id, entry])
          );
          const seen = new Set();
          const normalized = [];

          for (const report of Array.isArray(reports) ? reports : []) {
            if (!isReportActive(report, mode) || seen.has(report.id)) continue;
            seen.add(report.id);
            const existing = existingById.get(report.id);
            normalized.push(normalizeActiveEntry(report, mode, existing?.eta ?? null));
          }

          return {
            activeRescues: normalized,
            activeRescue: derivePrimaryActiveRescue(normalized),
          };
        }),

      upsertActiveRescue: (report, mode = 'user') =>
        set((state) => {
          if (!report || !report.id) return state;
          const current = Array.isArray(state.activeRescues) ? state.activeRescues : [];

          if (!isReportActive(report, mode)) {
            const filtered = current.filter((item) => item.id !== report.id);
            return {
              activeRescues: filtered,
              activeRescue: derivePrimaryActiveRescue(filtered),
            };
          }

          const existing = current.find((item) => item.id === report.id);
          const nextEntry = normalizeActiveEntry(report, mode, existing?.eta ?? null);
          const updated = existing
            ? current.map((item) => (item.id === report.id ? nextEntry : item))
            : [nextEntry, ...current];

          return {
            activeRescues: updated,
            activeRescue: derivePrimaryActiveRescue(updated),
          };
        }),

      removeActiveRescue: (reportId) =>
        set((state) => {
          const filtered = (state.activeRescues || []).filter((item) => item.id !== reportId);
          return {
            activeRescues: filtered,
            activeRescue: derivePrimaryActiveRescue(filtered),
          };
        }),

      startRescue: (reportId, mode = 'user', initialEta = null) =>
        set((state) => {
          if (!reportId) return state;
          const current = Array.isArray(state.activeRescues) ? state.activeRescues : [];
          const exists = current.some((item) => item.id === reportId);
          const nextList = exists
            ? current.map((item) =>
                item.id === reportId
                  ? { ...item, mode: mode || item.mode, eta: initialEta ?? item.eta }
                  : item
              )
            : [
                {
                  id: reportId,
                  reportId,
                  mode,
                  status: 'REPORTED',
                  rescuePhase: null,
                  description: 'Animal rescue report',
                  imageUrl: null,
                  createdAt: new Date().toISOString(),
                  locationLat: null,
                  locationLng: null,
                  rescuerLat: null,
                  rescuerLng: null,
                  eta: initialEta ?? null,
                },
                ...current,
              ];

          return {
            activeRescues: nextList,
            activeRescue: {
              isActive: true,
              reportId,
              mode,
              eta: initialEta ?? null,
            },
          };
        }),

      updateRescueEta: (newEta, reportId = null) =>
        set((state) => {
          const targetId = reportId || state.activeRescue?.reportId;
          const nextList = (state.activeRescues || []).map((item) =>
            item.id === targetId ? { ...item, eta: newEta } : item
          );
          const nextPrimary =
            state.activeRescue?.reportId === targetId
              ? { ...state.activeRescue, eta: newEta }
              : state.activeRescue;

          return {
            activeRescues: nextList,
            activeRescue: nextPrimary,
          };
        }),

      endRescue: () =>
        set({
          activeRescues: [],
          activeRescue: {
            isActive: false,
            reportId: null,
            mode: null,
            eta: null,
          },
        }),

      clearCache: () =>
        set({
          activeRescues: [],
          activeRescue: {
            isActive: false,
            reportId: null,
            mode: null,
            eta: null,
          },
        }),
    }),
    {
      name: 'activeRescue',
    }
  )
);
