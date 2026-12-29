import React, { useEffect, useRef, useState } from 'react';
import { TileLayer, useMap } from 'react-leaflet';
import {
  CARTO_ATTRIBUTION,
  CARTO_VOYAGER_URL,
  OSM_ATTRIBUTION,
  OSM_TILE_URL,
  extractCoords,
} from '../../utils/mapHelpers';

/**
 * Calls map.invalidateSize() on mount, window/container resize, and tab visibility
 * changes so Leaflet never renders blank, grey, or clipped tiles.
 */
export function MapResizeHandler() {
  const map = useMap();

  useEffect(() => {
    let rafId = null;
    const scheduleInvalidate = () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      rafId = requestAnimationFrame(() => {
        try {
          map.invalidateSize({ animate: false });
        } catch {
          // Map may already be tearing down during unmount
        }
      });
    };

    scheduleInvalidate();
    const initialTimer = setTimeout(scheduleInvalidate, 150);

    const container = map.getContainer();
    let observer = null;
    if (typeof ResizeObserver !== 'undefined' && container) {
      observer = new ResizeObserver(scheduleInvalidate);
      observer.observe(container);
    }

    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        scheduleInvalidate();
      }
    };

    window.addEventListener('resize', scheduleInvalidate);
    document.addEventListener('visibilitychange', onVisibilityChange);

    return () => {
      clearTimeout(initialTimer);
      if (rafId !== null) cancelAnimationFrame(rafId);
      if (observer) observer.disconnect();
      window.removeEventListener('resize', scheduleInvalidate);
      document.removeEventListener('visibilitychange', onVisibilityChange);
    };
  }, [map]);

  return null;
}

/**
 * Smoothly pans the map when valid target coordinates change without
 * recreating the MapContainer instance.
 */
export function MapRecenter({ center, duration = 0.4 }) {
  const map = useMap();
  const validCenter = extractCoords(center);
  const lat = validCenter ? validCenter[0] : null;
  const lng = validCenter ? validCenter[1] : null;

  useEffect(() => {
    if (lat === null || lng === null) return;
    map.panTo([lat, lng], { animate: true, duration });
  }, [lat, lng, duration, map]);

  return null;
}

/**
 * CARTO Voyager primary tile layer (when VITE_CARTO_API_KEY is configured)
 * with a single controlled fallback to OpenStreetMap after repeated primary
 * tile failures (no infinite loops). Falls back directly to OpenStreetMap when
 * no CARTO key is configured.
 */
export function ResilientTileLayer({ failureThreshold = 4, onFallbackChange }) {
  const hasCartoKey = Boolean(CARTO_VOYAGER_URL);
  const [provider, setProvider] = useState(hasCartoKey ? 'carto' : 'osm');
  const errorCountRef = useRef(0);
  const hasSwitchedRef = useRef(!hasCartoKey);

  const eventHandlers = {
    tileerror: () => {
      if (hasSwitchedRef.current) return;
      errorCountRef.current += 1;
      if (errorCountRef.current >= failureThreshold) {
        hasSwitchedRef.current = true;
        setProvider('osm');
        if (typeof onFallbackChange === 'function') {
          onFallbackChange('osm');
        }
      }
    },
    tileload: () => {
      if (!hasSwitchedRef.current && errorCountRef.current > 0) {
        errorCountRef.current = Math.max(0, errorCountRef.current - 1);
      }
    },
  };

  if (provider === 'osm' || !hasCartoKey) {
    return (
      <TileLayer
        key="osm-fallback"
        attribution={OSM_ATTRIBUTION}
        url={OSM_TILE_URL}
        maxZoom={19}
        crossOrigin={true}
      />
    );
  }

  return (
    <TileLayer
      key="carto-primary"
      attribution={CARTO_ATTRIBUTION}
      url={CARTO_VOYAGER_URL}
      maxZoom={19}
      crossOrigin={true}
      eventHandlers={eventHandlers}
    />
  );
}
