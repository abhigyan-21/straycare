import React, { useState, useEffect, useRef } from 'react';
import { Helmet } from 'react-helmet-async';
import { useParams, useNavigate } from 'react-router-dom';
import { MapContainer, Marker, Popup, Polyline } from 'react-leaflet';
import L from 'leaflet';
import 'leaflet/dist/leaflet.css';
import { User, Phone, MapPin, Ambulance, Info, ArrowLeft, FileText } from 'lucide-react';
import '../../styles/vet/VetTracking.css';
import apiClient, { getPartner } from '../../services/api';
import ActionLoader from '../../components/ActionLoader';
import AIVisionInsights from '../../components/AIVisionInsights';
import {
  extractCoords,
  fetchOsrmRoute,
  hasMovedSignificantly,
  normalizeCoords,
} from '../../utils/mapHelpers';
import {
  MapRecenter,
  MapResizeHandler,
  ResilientTileLayer,
} from '../../components/map/TrackingMapLayers';

// Icons
import ambulanceImg from '../../assets/images/ambulance.webp';
import hospitalImg from '../../assets/images/Hospital.webp';
import pickupImg from '../../assets/images/Pickup.webp';

const ambulanceIcon = new L.Icon({ iconUrl: ambulanceImg, iconSize: [60, 40], iconAnchor: [30, 20] });
const hospitalIcon = new L.Icon({ iconUrl: hospitalImg, iconSize: [50, 50], iconAnchor: [25, 50] });
const strayIcon = new L.Icon({ iconUrl: pickupImg, iconSize: [45, 45], iconAnchor: [22, 45] });

function VetTracking() {
  const { id } = useParams();
  const navigate = useNavigate();

  const [report, setReport] = useState(null);
  const [rescuerPos, setRescuerPos] = useState(null);
  const [hospitalPos, setHospitalPos] = useState(null);
  const [route, setRoute] = useState([]);
  const [routeUnavailable, setRouteUnavailable] = useState(false);
  const [eta, setEta] = useState(null);
  const [isLoading, setIsLoading] = useState(true);
  const lastRoutedPosRef = useRef(null);

  useEffect(() => {
    const fetchReport = async () => {
      try {
        const response = await apiClient.get(`/reports/${id}`);
        const data = response.data;
        const partner = getPartner(data);
        const reportCoords = extractCoords(data);

        setReport({
          id: data.id.substring(0, 8).toUpperCase(),
          type: data.pet?.breed || 'Stray Animal',
          description: data.description,
          location: reportCoords,
          reporter: data.reporter?.name || 'Anonymous',
          contact: data.reporter?.contact || 'N/A',
          status: data.status,
          rescuer: data.rescuer,
          aiVisionData: data.aiVisionData || null,
        });

        const liveRescuerCoords = normalizeCoords(data.rescuerLat, data.rescuerLng);
        setRescuerPos(liveRescuerCoords);

        const partnerCoords = normalizeCoords(partner?.lat, partner?.lng);
        setHospitalPos(partnerCoords);
      } catch (err) {
        console.error("Failed to fetch live report tracking details:", err);
      } finally {
        setIsLoading(false);
      }
    };
    fetchReport();
  }, [id]);

  useEffect(() => {
    if (!report?.location || !rescuerPos) {
      setRoute([]);
      setRouteUnavailable(false);
      return;
    }

    if (
      lastRoutedPosRef.current &&
      !hasMovedSignificantly(lastRoutedPosRef.current, rescuerPos, 0.1)
    ) {
      return;
    }

    const controller = new AbortController();
    let cancelled = false;

    const fetchRoute = async () => {
      setRouteUnavailable(false);
      const result = await fetchOsrmRoute(rescuerPos, report.location, {
        timeoutMs: 8000,
        signal: controller.signal,
      });
      if (cancelled) return;

      if (result) {
        lastRoutedPosRef.current = rescuerPos;
        setRoute(result.coords);
        if (result.durationMins !== null) {
          setEta(result.durationMins);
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
  }, [report?.location, rescuerPos]);

  if (isLoading) {
    return <ActionLoader message="Syncing GPS tracking coordinates..." />;
  }

  if (!report) {
    return (
      <div className="vet-tracking-page" style={{ padding: '50px', textAlign: 'center' }}>
        <button className="back-btn" onClick={() => navigate(-1)}>
          <ArrowLeft size={20} />
          <span>Back to Dashboard</span>
        </button>
        <h2 style={{ marginTop: '20px' }}>Report not found or tracking not initialized.</h2>
      </div>
    );
  }

  // Driver details populated dynamically from the backend report.rescuer details
  const driver = {
    name: report.rescuer?.name || "Sunil Kumar",
    phone: report.rescuer?.contact || report.rescuer?.email || "+91 88776 65544",
    vehicle: "Ambulance Vehicle",
    status: report.status === 'ASSIGNED' ? "Heading to Stray" : report.status.toLowerCase().replace('_', ' ')
  };

  return (
    <>
      <Helmet>
        <title>Furzo Vet Portal - Live Tracking</title>
        <meta name="description" content="Monitor the live GPS location of rescuers transporting animals to your clinic on the Furzo Vet Portal." />
      </Helmet>
      <div className="vet-tracking-page">
        <div className="tracking-header">
          <button className="back-btn" onClick={() => navigate(-1)}>
            <ArrowLeft size={20} />
            <span>Back to Dashboard</span>
          </button>
          <h1>Rescue Tracking: {report.id}</h1>
        </div>

        <div className="tracking-container">
          {/* Sidebar Info */}
          <div className="tracking-sidebar">
            <div className="eta-card">
              <span className="eta-label">Estimated Time to Arrival</span>
              <span className="eta-value">{eta !== null ? `${eta} mins` : '—'}</span>
            </div>
            <div className="tracking-card">
              <h3 className="card-title"><Ambulance size={18} /> Driver Details</h3>
              <div className="driver-info">
                <div className="info-row">
                  <User size={16} />
                  <div>
                    <span className="label">Rescuer Name</span>
                    <span className="value">{driver.name}</span>
                  </div>
                </div>
                <div className="info-row">
                  <Phone size={16} />
                  <div>
                    <span className="label">Contact</span>
                    <span className="value">{driver.phone}</span>
                  </div>
                </div>
                <div className="info-row">
                  <Info size={16} />
                  <div>
                    <span className="label">Vehicle</span>
                    <span className="value">{driver.vehicle}</span>
                  </div>
                </div>
              </div>
            </div>

            <div className="tracking-card">
              <h3 className="card-title"><MapPin size={18} /> Stray Details</h3>
              <div className="stray-info">
                <div className="info-row">
                  <Info size={16} />
                  <div>
                    <span className="label">Type</span>
                    <span className="value">{report.type}</span>
                  </div>
                </div>
                <div className="info-row">
                  <FileText size={16} />
                  <div>
                    <span className="label">Description</span>
                    <span className="value">{report.description}</span>
                  </div>
                </div>
                <div className="info-row">
                  <User size={16} />
                  <div>
                    <span className="label">Reporter</span>
                    <span className="value">{report.reporter}</span>
                  </div>
                </div>
              </div>
              {report.aiVisionData && (
                <div style={{ width: '100%', marginTop: '12px' }}>
                  <AIVisionInsights aiData={report.aiVisionData} defaultExpanded={true} />
                </div>
              )}
            </div>
          </div>

          {/* Map View */}
          <div className="map-wrapper">
            {!(rescuerPos || report.location || hospitalPos) ? (
              <div className="vet-map-fallback">
                Live GPS coordinates are unavailable for this report.
              </div>
            ) : (
              <>
                {routeUnavailable && (
                  <div className="vet-route-notice">
                    Route unavailable — showing live markers only.
                  </div>
                )}
                <MapContainer
                  center={rescuerPos || report.location || hospitalPos}
                  zoom={14}
                  style={{ height: '100%', width: '100%' }}
                >
                  <ResilientTileLayer />
                  <MapResizeHandler />

                  {route.length > 0 && (
                    <Polyline positions={route} color="#2196F3" weight={6} dashArray="1, 10" />
                  )}

                  {report.location && (
                    <Marker position={report.location} icon={strayIcon}>
                      <Popup>Stray Animal Location</Popup>
                    </Marker>
                  )}
                  {hospitalPos && (
                    <Marker position={hospitalPos} icon={hospitalIcon}>
                      <Popup>Your Clinic</Popup>
                    </Marker>
                  )}
                  {rescuerPos && (
                    <Marker position={rescuerPos} icon={ambulanceIcon}>
                      <Popup>Driver Location</Popup>
                    </Marker>
                  )}

                  <MapRecenter center={rescuerPos || report.location || hospitalPos} duration={0.5} />
                </MapContainer>
              </>
            )}
          </div>
        </div>
      </div>
    </>
  );
}

export default VetTracking;
