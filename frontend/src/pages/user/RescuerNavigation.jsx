import React, { useState, useEffect, useMemo } from 'react';
import { Helmet } from 'react-helmet-async';
import { useParams, useNavigate } from 'react-router-dom';
import { useRescueStore } from '../../store/rescueStore';
import { useAuthStore } from '../../store/authStore';
import { MapContainer, Marker, Popup, Polyline } from 'react-leaflet';
import L from 'leaflet';
import AIVisionInsights from '../../components/AIVisionInsights';
import '../../styles/user/RescuerPages.css';
import apiClient, { getPartner } from '../../services/api';
import ActionLoader from '../../components/ActionLoader';
import {
  extractCoords,
  fetchOsrmRoute,
  getDistanceKm,
  normalizeCoords,
} from '../../utils/mapHelpers';
import {
  MapRecenter,
  MapResizeHandler,
  ResilientTileLayer,
} from '../../components/map/TrackingMapLayers';

// Reuse Icons from LiveTracking
import ambulanceImg from '../../assets/images/ambulance.webp';
import hospitalImg from '../../assets/images/Hospital.webp';
import pickupImg from '../../assets/images/Pickup.webp';

const ambulanceIcon = new L.Icon({ iconUrl: ambulanceImg, iconSize: [60, 40], iconAnchor: [30, 20] });
const hospitalIcon = new L.Icon({ iconUrl: hospitalImg, iconSize: [50, 50], iconAnchor: [25, 50] });
const strayIcon = new L.Icon({ iconUrl: pickupImg, iconSize: [45, 45], iconAnchor: [22, 45] });

function RescuerNavigation() {
  const { reportId } = useParams();
  const { startRescue, endRescue, updateRescueEta } = useRescueStore();
  const { user } = useAuthStore();
  const navigate = useNavigate();

  const [report, setReport] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const [rescuerPos, setRescuerPos] = useState(null); // Populated strictly from live geolocation
  const [initialPos, setInitialPos] = useState(null);
  const [stage, setStage] = useState('TO_STRAY'); // 'TO_STRAY' or 'TO_HOSPITAL'
  const [route, setRoute] = useState([]);
  const [routeUnavailable, setRouteUnavailable] = useState(false);
  const [resolvedAddress, setResolvedAddress] = useState('Fetching location address...');
  const [nearestClinic, setNearestClinic] = useState(null);

  // Fetch live report details
  useEffect(() => {
    if (!reportId) return;

    const fetchReport = async () => {
      setIsLoading(true);
      try {
        const response = await apiClient.get(`/reports/${reportId}`);
        setReport(response.data);
        if (response.data?.status === 'RESCUED') {
          setStage('TO_HOSPITAL');
        }
      } catch (err) {
        console.error("Error fetching report from API:", err);
      } finally {
        setIsLoading(false);
      }
    };

    fetchReport();
  }, [reportId]);

  // Set initial rescue phase when rescuer opens navigation
  useEffect(() => {
    if (!reportId) return;
    // Only set phase if the report isn't already at RESCUED stage
    // (rescuer may reopen the nav page mid-rescue)
    apiClient.patch(`/reports/${reportId}/phase`, { phase: 'HEADING_TO_ANIMAL' })
      .catch(err => console.error('Failed to set rescue phase:', err));
  }, [reportId]);

  // Geolocation for rescuer real-time position tracking
  useEffect(() => {
    if (!("geolocation" in navigator)) {
      console.warn("Geolocation is not supported by this browser");
      return;
    }

    const handleSuccess = (position) => {
      const coords = normalizeCoords(position?.coords?.latitude, position?.coords?.longitude);
      if (!coords) return;
      setRescuerPos(coords);
      setInitialPos((prev) => prev || coords);
    };

    const handleError = (error) => {
      console.error("Error watching live geolocation for rescuer navigation:", error);
    };

    const options = {
      enableHighAccuracy: true,
      maximumAge: 0,
      timeout: 10000
    };

    if (!navigator.geolocation) {
      console.warn("Geolocation is not supported by your browser");
      return;
    }

    const watchId = navigator.geolocation.watchPosition(handleSuccess, handleError, options);

    return () => {
      if (navigator.geolocation) {
        navigator.geolocation.clearWatch(watchId);
      }
    };
  }, []);

  // Compute location arrays safely (memoized to stabilize references)
  const reportLocation = useMemo(() => {
    return report ? extractCoords(report) : null;
  }, [report]);

  const rescuerPartner = getPartner(report?.rescuer);
  const userPartner = getPartner(user);
  const reportPartner = getPartner(report);
  const assignedHospitalLocation = useMemo(() => {
    return (
      normalizeCoords(rescuerPartner?.lat, rescuerPartner?.lng) ||
      normalizeCoords(userPartner?.lat, userPartner?.lng) ||
      normalizeCoords(reportPartner?.lat, reportPartner?.lng) ||
      null
    );
  }, [rescuerPartner?.lat, rescuerPartner?.lng, userPartner?.lat, userPartner?.lng, reportPartner?.lat, reportPartner?.lng]);

  const hospitalLocation = useMemo(() => {
    const clinicCoords = nearestClinic ? normalizeCoords(nearestClinic.lat, nearestClinic.lng) : null;
    return assignedHospitalLocation || clinicCoords;
  }, [assignedHospitalLocation, nearestClinic]);

  // Fetch nearest clinic if none is explicitly assigned
  useEffect(() => {
    if (assignedHospitalLocation) return;
    if (!reportLocation) return;

    const fetchNearestClinic = async () => {
      try {
        const response = await apiClient.get('/reports/clinics');
        const clinics = response.data;
        if (clinics && clinics.length > 0) {
          let nearest = null;
          let minDistance = Infinity;
          for (const clinic of clinics) {
            const clinicCoords = normalizeCoords(clinic?.lat, clinic?.lng);
            if (!clinicCoords) continue;
            const dist = getDistanceKm(reportLocation, clinicCoords);
            if (dist !== null && dist < minDistance) {
              minDistance = dist;
              nearest = clinic;
            }
          }
          setNearestClinic(nearest);
        }
      } catch (err) {
        console.error("Error fetching nearest clinic:", err);
      }
    };
    fetchNearestClinic();
  }, [assignedHospitalLocation, reportLocation]);

  // Resolve human-readable address (correctly handles 0-valued coords)
  useEffect(() => {
    if (!report) return;
    if (report.address) {
      setResolvedAddress(report.address);
      return;
    }
    const coords = extractCoords(report);
    if (!coords) {
      setResolvedAddress('No valid coordinates provided');
      return;
    }
    const [lat, lng] = coords;
    const controller = new AbortController();
    const fetchAddress = async () => {
      try {
        const response = await fetch(
          `https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lng}&localityLanguage=en`,
          { signal: controller.signal }
        );
        if (!response.ok) throw new Error('Reverse geocode failed');
        const data = await response.json();
        setResolvedAddress(`${data.locality || data.city || 'Unknown Location'}, ${data.principalSubdivision || data.countryName}`);
      } catch (err) {
        if (err?.name === 'AbortError') return;
        setResolvedAddress(`Lat: ${lat.toFixed(4)}, Lng: ${lng.toFixed(4)}`);
      }
    };
    fetchAddress();
    return () => controller.abort();
  }, [report]);

  useEffect(() => {
    if (reportId) {
      startRescue(reportId, 'rescuer', 8);
    }
  }, [reportId, startRescue]);

  // Update live coordinates in database (only when real geolocation is available)
  useEffect(() => {
    if (!reportId || !rescuerPos) return;

    const [rescuerLat, rescuerLng] = rescuerPos;

    const updateDBLocation = async () => {
      try {
        await apiClient.patch(`/reports/${reportId}/location`, {
          lat: rescuerLat,
          lng: rescuerLng
        });
      } catch (err) {
        console.error("Error updating location in DB:", err);
      }
    };

    // Debounce/Throttle to avoid overloading (update every 1 second while driving)
    const timer = setTimeout(updateDBLocation, 1000);
    return () => clearTimeout(timer);
  }, [rescuerPos, reportId]);

  // Fetch Route from OSRM with timeout & cancellation
  useEffect(() => {
    if (!reportLocation || !initialPos) return;

    const start = initialPos;
    const end = stage === 'TO_STRAY' ? reportLocation : hospitalLocation;
    if (!start || !end) return;

    const controller = new AbortController();
    let cancelled = false;

    const fetchRoute = async () => {
      setRouteUnavailable(false);
      const result = await fetchOsrmRoute(start, end, { timeoutMs: 8000, signal: controller.signal });
      if (cancelled) return;

      if (result) {
        setRoute(result.coords);
        if (result.durationMins !== null) {
          updateRescueEta(result.durationMins);
        }
      } else {
        setRoute([]);
        setRouteUnavailable(true);
      }
    };
    fetchRoute();

    return () => {
      cancelled = true;
      controller.abort();
    };
  }, [
    stage,
    reportLocation,
    hospitalLocation,
    initialPos,
    updateRescueEta
  ]);

  const handleOpenGoogleMaps = () => {
    const destination = stage === 'TO_STRAY' ? reportLocation : hospitalLocation;
    if (!destination) return;

    const originParam = rescuerPos ? `&origin=${rescuerPos[0]},${rescuerPos[1]}` : '';
    const url = `https://www.google.com/maps/dir/?api=1${originParam}&destination=${destination[0]},${destination[1]}&travelmode=driving`;
    window.open(url, '_blank', 'noopener,noreferrer');
  };

  const handleConfirmPickup = async () => {
    if (!reportId) return;
    try {
      await apiClient.patch(`/reports/${reportId}/status`, { status: 'RESCUED' });
      await apiClient.patch(`/reports/${reportId}/phase`, { phase: 'HEADING_TO_CLINIC' });
      setStage('TO_HOSPITAL');
    } catch (err) {
      console.error("Error setting report status to RESCUED:", err);
      setStage('TO_HOSPITAL');
    }
  };

  const handleRescueCompleted = async () => {
    if (!reportId) return;
    try {
      // Status stays RESCUED — the vet manages treatment from here.
      // Just clear the phase so the dashboard knows the animal has arrived.
      await apiClient.patch(`/reports/${reportId}/phase`, { phase: null });
    } catch (err) {
      console.error("Error clearing rescue phase:", err);
    } finally {
      endRescue();
      navigate('/rescuer/dashboard');
    }
  };

  if (isLoading || !report) {
    return <ActionLoader message="Loading navigation console..." />;
  }

  return (
    <>
      <Helmet>
        <title>Furzo - Rescuer Navigation</title>
        <meta name="description" content="Navigate to the animal's location and transport it safely to the clinic with Furzo's real-time rescuer navigation." />
      </Helmet>
      <div className="rescuer-nav-page">
        <div className="patient-panel">
          <h2>Patient Details</h2>
          <div className="patient-pic-large">
            {report.mediaUrls && report.mediaUrls[0] ? (
              <img src={report.mediaUrls[0]} alt="pet preview" style={{ width: '100%', height: '100%', objectFit: 'cover', borderRadius: '12px' }} />
            ) : (
              'pet pic'
            )}
          </div>

          <div className="patient-info-list">
            <div className="detail-block">
              <strong>Reported By:</strong>
              <p>{report.reporter?.name || 'Anonymous'}</p>
            </div>
            <div className="detail-block">
              <strong>Report:</strong>
              <p>{report.type ? `${report.type}: ` : ''}{report.description}</p>
            </div>
            <div className="detail-block">
              <strong>Location:</strong>
              <p>{resolvedAddress}</p>
            </div>
            <div className="detail-block">
              <strong>Contact:</strong>
              <p>{report.reporter?.phone || 'N/A'}</p>
            </div>
          </div>

          {report.aiVisionData && (
            <div style={{ width: '100%', marginTop: '12px', marginBottom: '12px' }}>
              <AIVisionInsights aiData={report.aiVisionData} defaultExpanded={true} />
            </div>
          )}

          <div className="nav-actions">
            {stage === 'TO_STRAY' ? (
              <button className="confirm-pickup-btn" onClick={handleConfirmPickup}>
                Confirm Pickup
              </button>
            ) : (
              <button className="confirm-pickup-btn" style={{ background: '#2196F3' }} onClick={handleRescueCompleted}>
                Rescue Completed
              </button>
            )}
            <button className="google-maps-btn" onClick={handleOpenGoogleMaps}>
              Navigate with Google Maps
            </button>
          </div>
        </div>

        <div className="nav-map-container">
          {!(rescuerPos || reportLocation || hospitalLocation) ? (
            <div className="nav-map-fallback">
              Rescue location coordinates are unavailable for this report.
            </div>
          ) : (
            <MapContainer
              center={rescuerPos || reportLocation || hospitalLocation}
              zoom={15}
              style={{ height: '100%', width: '100%' }}
            >
              <ResilientTileLayer />
              <MapResizeHandler />

              {route.length > 0 && (
                <Polyline positions={route} color={stage === 'TO_STRAY' ? '#2196F3' : '#3eba11'} weight={6} />
              )}

              {reportLocation && (
                <Marker position={reportLocation} icon={strayIcon}><Popup>Stray Animal</Popup></Marker>
              )}
              {hospitalLocation && (
                <Marker position={hospitalLocation} icon={hospitalIcon}><Popup>Clinic</Popup></Marker>
              )}
              {rescuerPos && (
                <Marker position={rescuerPos} icon={ambulanceIcon} zIndexOffset={1000}><Popup>Your Location</Popup></Marker>
              )}

              <MapRecenter center={rescuerPos || reportLocation || hospitalLocation} duration={0.5} />
            </MapContainer>
          )}

          {routeUnavailable && (
            <div className="nav-route-notice">
              Route unavailable — use Google Maps for turn-by-turn directions.
            </div>
          )}

          <div className="map-overlay-info">
            <div>Next Step: <strong>{stage === 'TO_STRAY' ? 'Reach the Animal' : 'Head to Hospital'}</strong></div>
            <div>Stage: <strong>{stage === 'TO_STRAY' ? 'To Stray' : 'To Clinic'}</strong></div>
          </div>
        </div>
      </div>
    </>
  );
}

export default RescuerNavigation;
