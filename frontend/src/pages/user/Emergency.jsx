import React, { useState, useEffect, useRef } from 'react';
import { Helmet } from 'react-helmet-async';
import { Plus, CheckCircle, AlertTriangle } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import '../../styles/user/Emergency.css';
import { useAuthStore } from '../../store/authStore';
import { useRescueStore } from '../../store/rescueStore';
import apiClient from '../../services/api';
import EmergencyImageAssessmentPreview from '../../components/EmergencyImageAssessmentPreview';

const MANUAL_VERIFICATION_STATUSES = new Set([
    'INSUFFICIENT_INFORMATION',
    'FAILED',
    'TIMEOUT',
    'API_UNAVAILABLE',
]);

function Emergency({ openAuthModal }) {
    const navigate = useNavigate();
    const { isLoggedIn, user } = useAuthStore();
    const [imagePreview, setImagePreview] = useState(null);
    const [location, setLocation] = useState('Fetching location...');
    const [isReporting, setIsReporting] = useState(false);
    const [coordinates, setCoordinates] = useState({ lat: 30.7333, lon: 76.7794 });

    // Reporter detail states for autofill
    const [reporterName, setReporterName] = useState('');
    const [reporterPhone, setReporterPhone] = useState('');
    const [reporterEmail, setReporterEmail] = useState('');
    const [errorMessage, setErrorMessage] = useState('');

    // Pre-submission AI validation states
    const [isAnalyzing, setIsAnalyzing] = useState(false);
    const [assessmentData, setAssessmentData] = useState(null);
    const [assessmentId, setAssessmentId] = useState(null);
    const [assessmentStatus, setAssessmentStatus] = useState(null);
    const [assessmentExpiresAt, setAssessmentExpiresAt] = useState(null);
    const [isExpired, setIsExpired] = useState(false);
    const [manualVerificationConfirmed, setManualVerificationConfirmed] = useState(false);

    const analysisSeqRef = useRef(0);
    const abortControllerRef = useRef(null);
    const fileInputRef = useRef(null);

    useEffect(() => {
        if (isLoggedIn && user) {
            setReporterName(user.name || '');
            setReporterPhone(user.phone || user.contact || '');
            setReporterEmail(user.email || '');
        }
    }, [isLoggedIn, user]);

    useEffect(() => {
        if ("geolocation" in navigator) {
            navigator.geolocation.getCurrentPosition(
                async (position) => {
                    const lat = position.coords.latitude;
                    const lon = position.coords.longitude;
                    setCoordinates({ lat, lon });
                    try {
                        const response = await fetch(`https://api.bigdatacloud.net/data/reverse-geocode-client?latitude=${lat}&longitude=${lon}&localityLanguage=en`);
                        const data = await response.json();
                        setLocation(`${data.locality || data.city || 'Unknown Location'}, ${data.principalSubdivision || data.countryName}`);
                    } catch (err) {
                        console.warn("Reverse geocoding failed", err);
                        setLocation(`Lat: ${lat.toFixed(4)}, Lng: ${lon.toFixed(4)}`);
                    }
                },
                (error) => {
                    console.error("Error getting location", error);
                    setLocation('Location access denied or unavailable');
                }
            );
        } else {
            setLocation('Geolocation not supported by browser');
        }
    }, []);

    // Track 15-minute assessment expiration
    useEffect(() => {
        if (!assessmentExpiresAt) return undefined;
        const msLeft = new Date(assessmentExpiresAt).getTime() - Date.now();
        if (msLeft <= 0) {
            setIsExpired(true);
            return undefined;
        }
        const timer = setTimeout(() => setIsExpired(true), msLeft);
        return () => clearTimeout(timer);
    }, [assessmentExpiresAt]);

    // Cancel any in-flight analysis on unmount
    useEffect(() => {
        return () => {
            if (abortControllerRef.current) abortControllerRef.current.abort();
        };
    }, []);

    const resetAnalysisState = () => {
        if (abortControllerRef.current) {
            abortControllerRef.current.abort();
            abortControllerRef.current = null;
        }
        analysisSeqRef.current += 1;
        setIsAnalyzing(false);
        setAssessmentData(null);
        setAssessmentId(null);
        setAssessmentStatus(null);
        setAssessmentExpiresAt(null);
        setIsExpired(false);
        setManualVerificationConfirmed(false);
    };

    const compressImage = (file, maxWidth = 1024, maxHeight = 1024, quality = 0.75) => {
        return new Promise((resolve, reject) => {
            const reader = new FileReader();
            reader.readAsDataURL(file);
            reader.onload = (event) => {
                const img = new Image();
                img.src = event.target.result;
                img.onload = () => {
                    const canvas = document.createElement('canvas');
                    let width = img.width;
                    let height = img.height;

                    if (width > height) {
                        if (width > maxWidth) {
                            height = Math.round((height * maxWidth) / width);
                            width = maxWidth;
                        }
                    } else if (height > maxHeight) {
                        width = Math.round((width * maxHeight) / height);
                        height = maxHeight;
                    }

                    canvas.width = width;
                    canvas.height = height;

                    const ctx = canvas.getContext('2d');
                    ctx.drawImage(img, 0, 0, width, height);

                    const dataUrl = canvas.toDataURL('image/jpeg', quality);
                    resolve(dataUrl);
                };
                img.onerror = (err) => reject(err);
            };
            reader.onerror = (err) => reject(err);
        });
    };

    const runPreSubmissionAnalysis = async (dataUrl) => {
        if (!isLoggedIn) {
            setErrorMessage('Please sign in to analyze and submit an emergency report.');
            return;
        }

        if (abortControllerRef.current) abortControllerRef.current.abort();
        const controller = new AbortController();
        abortControllerRef.current = controller;
        const seq = ++analysisSeqRef.current;

        setIsAnalyzing(true);
        setErrorMessage('');
        setAssessmentData({ status: 'PENDING' });
        setAssessmentId(null);
        setAssessmentStatus(null);
        setAssessmentExpiresAt(null);
        setIsExpired(false);
        setManualVerificationConfirmed(false);

        try {
            const response = await apiClient.post(
                '/reports/analyze-image',
                { image: dataUrl },
                { signal: controller.signal }
            );
            // Ignore stale response if user replaced/removed the image
            if (seq !== analysisSeqRef.current) return;

            const data = response.data;
            setAssessmentId(data.assessmentId || null);
            setAssessmentStatus(data.status);
            setAssessmentData(data.assessment || { status: data.status });
            setAssessmentExpiresAt(data.expiresAt || null);
        } catch (err) {
            if (err.name === 'CanceledError' || err.code === 'ERR_CANCELED') return;
            if (seq !== analysisSeqRef.current) return;

            const msg = err.response?.data?.error || 'AI visual screening is temporarily unavailable.';
            if (err.response?.status === 400 || err.response?.status === 413) {
                setAssessmentData(null);
                setAssessmentStatus(null);
                setErrorMessage(msg);
            } else {
                setAssessmentStatus('API_UNAVAILABLE');
                setAssessmentData({
                    status: 'API_UNAVAILABLE',
                    message: `${msg} You can still submit with manual verification.`,
                });
            }
        } finally {
            if (seq === analysisSeqRef.current) {
                setIsAnalyzing(false);
            }
        }
    };

    const handleImageChange = async (e) => {
        const file = e.target.files?.[0];
        if (!file) return;

        if (!['image/jpeg', 'image/png', 'image/webp', 'image/gif'].includes(file.type)) {
            setErrorMessage('Only JPEG, PNG, WEBP, or GIF images are supported.');
            return;
        }

        try {
            setErrorMessage('');
            resetAnalysisState();
            const compressedDataUrl = await compressImage(file);
            setImagePreview(compressedDataUrl);
            await runPreSubmissionAnalysis(compressedDataUrl);
        } catch (err) {
            console.error("Error compressing image:", err);
            setErrorMessage("Failed to process image. Please try again.");
        }
    };

    const handleRemoveImage = () => {
        resetAnalysisState();
        setImagePreview(null);
        setErrorMessage('');
        if (fileInputRef.current) fileInputRef.current.value = '';
    };

    const requiresManualVerification = MANUAL_VERIFICATION_STATUSES.has(assessmentStatus);
    const isNonAnimal = assessmentStatus === 'NON_ANIMAL';
    const isSubmitBlocked =
        isReporting ||
        isAnalyzing ||
        !imagePreview ||
        isNonAnimal ||
        isExpired ||
        (requiresManualVerification && !manualVerificationConfirmed);

    const handleSubmit = async (e) => {
        e.preventDefault();

        if (!isLoggedIn) {
            alert("Please sign in or register to report an emergency.");
            if (openAuthModal) openAuthModal('signin');
            return;
        }

        const descriptionVal = e.target.querySelector('textarea').value;

        if (!imagePreview) {
            setErrorMessage("Please upload a picture of the animal/situation.");
            return;
        }
        if (isAnalyzing) {
            setErrorMessage("Please wait for image analysis to complete.");
            return;
        }
        if (isNonAnimal) {
            setErrorMessage("No animal was detected in this image. Please upload a clear animal photograph.");
            return;
        }
        if (isExpired) {
            setErrorMessage("Your image analysis expired. Please click Re-analyze before submitting.");
            return;
        }
        if (requiresManualVerification && !manualVerificationConfirmed) {
            setErrorMessage("Please confirm manual verification to submit this emergency report.");
            return;
        }
        if (!descriptionVal || !descriptionVal.trim()) {
            setErrorMessage("Please write a brief description of the emergency.");
            return;
        }

        setIsReporting(true);
        setErrorMessage('');

        try {
            const response = await apiClient.post('/reports', {
                locationLat: coordinates.lat,
                locationLng: coordinates.lon,
                description: descriptionVal.trim(),
                mediaUrls: [imagePreview],
                assessmentId: assessmentId || undefined,
                manualVerificationConfirmed: requiresManualVerification ? manualVerificationConfirmed : false,
            });

            if (response?.data?.id) {
                useRescueStore.getState().upsertActiveRescue(response.data, 'user');
            }

            setTimeout(() => {
                navigate(`/live-track/${response.data.id}`);
            }, 800);
        } catch (err) {
            const msg = err.response?.data?.error || "Could not report, please try again.";
            const code = err.response?.data?.code;
            if (code === 'ASSESSMENT_EXPIRED') setIsExpired(true);
            if (code === 'NON_ANIMAL') {
                setAssessmentStatus('NON_ANIMAL');
                if (err.response?.data?.assessment) setAssessmentData(err.response.data.assessment);
            }
            setErrorMessage(msg);
            setIsReporting(false);
        }
    };

    if (isReporting) {
        return (
            <div className="reporting-loader-overlay">
                <div className="loader-content">
                    <CheckCircle size={80} color="#8BC34A" className="check-icon-anim" />
                    <h1>REPORTED</h1>
                    <p>Redirecting to live tracking...</p>
                </div>
            </div>
        );
    }

    return (
        <>
            <Helmet>
                <title>Furzo - Report an Emergency</title>
                <meta name="description" content="Report an injured or distressed stray animal in your area. Upload photos, share location, and connect with nearby rescuers instantly." />
            </Helmet>
            <p className="emergency-title">Report for adoption or rescue</p>
            <div className="emergency-page">
                {imagePreview ? (
                    <EmergencyImageAssessmentPreview
                        imageSrc={imagePreview}
                        aiData={assessmentData}
                        isAnalyzing={isAnalyzing}
                        isExpired={isExpired}
                        onReanalyze={() => runPreSubmissionAnalysis(imagePreview)}
                        onRemove={handleRemoveImage}
                    />
                ) : (
                    <div className="emergency-left">
                        <Plus className="upload-icon" strokeWidth={1} />
                        <input
                            ref={fileInputRef}
                            type="file"
                            accept="image/jpeg,image/png,image/webp,image/gif"
                            className="upload-input"
                            onChange={handleImageChange}
                            aria-label="Upload emergency picture"
                        />
                    </div>
                )}

                <div className="emergency-right">
                    <form onSubmit={handleSubmit} style={{ width: '100%', display: 'flex', flexDirection: 'column', gap: '20px' }}>
                        {errorMessage && (
                            <div className="emergency-error-message" style={{ color: '#e74c3c', padding: '12px 16px', background: '#fdf2f2', border: '1px solid #fde2e2', borderRadius: '12px', fontWeight: '600', textAlign: 'center', fontSize: '0.95rem', display: 'flex', alignItems: 'center', justifyContent: 'center', gap: '8px' }}>
                                <AlertTriangle size={18} /> {errorMessage}
                            </div>
                        )}

                        {imagePreview && requiresManualVerification && !isExpired && (
                            <label style={{ display: 'flex', alignItems: 'flex-start', gap: '8px', padding: '12px 14px', borderRadius: '12px', background: '#fffbeb', border: '1px solid #fde68a', color: '#78350f', fontSize: '0.88rem', cursor: 'pointer' }}>
                                <input
                                    type="checkbox"
                                    checked={manualVerificationConfirmed}
                                    onChange={(e) => setManualVerificationConfirmed(e.target.checked)}
                                    style={{ marginTop: '3px' }}
                                />
                                <span>I confirm this is a real animal emergency requiring manual verification by rescuers.</span>
                            </label>
                        )}

                        <div className="description-box">
                            <textarea
                                placeholder="Describe the emergency in brief"
                                aria-label="Emergency description"
                                required
                            ></textarea>
                        </div>

                        <div className="details-form">
                            <div className="input-group">
                                <span className="input-label">name<span className="required-star">*</span>:</span>
                                <input
                                    type="text"
                                    required
                                    value={reporterName}
                                    onChange={(e) => setReporterName(e.target.value)}
                                />
                            </div>

                            <div className="input-group">
                                <span className="input-label">phone<span className="required-star">*</span>:</span>
                                <input
                                    type="tel"
                                    required
                                    maxLength="10"
                                    value={reporterPhone}
                                    onChange={(e) => setReporterPhone(e.target.value)}
                                />
                            </div>

                            <div className="input-group">
                                <span className="input-label">email:</span>
                                <input
                                    type="email"
                                    value={reporterEmail}
                                    onChange={(e) => setReporterEmail(e.target.value)}
                                />
                            </div>

                            <div className="input-group">
                                <span className="input-label">location:</span>
                                <input type="text" value={location} readOnly title="Location auto-fetched from device" />
                            </div>
                        </div>

                        <div className="report-button-container">
                            <button
                                type="submit"
                                className="report-btn"
                                disabled={isSubmitBlocked}
                                style={{ opacity: isSubmitBlocked ? 0.55 : 1, cursor: isSubmitBlocked ? 'not-allowed' : 'pointer' }}
                            >
                                {isAnalyzing ? 'analyzing...' : 'report'}
                            </button>
                        </div>
                    </form>
                </div>
            </div>
        </>
    );
}

export default Emergency;
