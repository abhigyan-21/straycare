import React, { useState, useRef, useEffect, useCallback } from 'react';
import {
    Sparkles,
    Eye,
    EyeOff,
    RefreshCw,
    Trash2,
    AlertTriangle,
    ShieldAlert,
    Info,
    ChevronsDown,
    Loader2,
} from 'lucide-react';
import '../styles/user/EmergencyImageAssessmentPreview.css';

const isKnown = (val) => {
    if (val === null || val === undefined || val === '') return false;
    const s = String(val).trim().toLowerCase();
    return s !== 'unknown' && s !== 'none' && s !== 'n/a';
};

const getUrgencyMeta = (urgency) => {
    const u = String(urgency || '').trim().toUpperCase();
    if (u === 'CRITICAL') return { label: 'Critical', cls: 'eap-urgency-critical' };
    if (u === 'HIGH') return { label: 'High', cls: 'eap-urgency-high' };
    if (u === 'MEDIUM') return { label: 'Medium', cls: 'eap-urgency-medium' };
    if (u === 'LOW') return { label: 'Low', cls: 'eap-urgency-low' };
    return { label: 'Unknown', cls: 'eap-urgency-unknown' };
};

const buildInjuryTags = (inj) => {
    const tags = [];
    if (inj.bleeding === 'YES') tags.push({ label: 'Bleeding suspected', cls: 'eap-tag-danger' });
    if (inj.swelling === 'YES') tags.push({ label: 'Swelling observed', cls: 'eap-tag-warning' });
    if (inj.openWound === 'YES') tags.push({ label: 'Open wound', cls: 'eap-tag-danger' });
    if (inj.abnormalPosition === 'YES') tags.push({ label: 'Abnormal positioning', cls: 'eap-tag-warning' });
    if (inj.confidenceLabel && inj.confidenceLabel !== 'UNKNOWN') {
        tags.push({
            label: `${inj.confidenceLabel.charAt(0) + inj.confidenceLabel.slice(1).toLowerCase()} confidence`,
            cls: 'eap-tag-positive',
        });
    }
    return tags;
};

const EmergencyImageAssessmentPreview = ({
    imageSrc,
    aiData,
    isAnalyzing,
    isExpired,
    onReanalyze,
    onRemove,
}) => {
    const [showOriginal, setShowOriginal] = useState(false);
    const [hasMoreScroll, setHasMoreScroll] = useState(false);
    const bodyRef = useRef(null);

    const status = String(aiData?.assessmentStatus || aiData?.status || '').toUpperCase();
    const effectiveStatus = isAnalyzing ? 'PENDING' : status;

    const updateScrollIndicator = useCallback(() => {
        const el = bodyRef.current;
        if (!el) {
            setHasMoreScroll(false);
            return;
        }
        const remaining = el.scrollHeight - el.clientHeight - el.scrollTop;
        setHasMoreScroll(el.scrollHeight > el.clientHeight + 4 && remaining > 8);
    }, []);

    useEffect(() => {
        const frame = requestAnimationFrame(updateScrollIndicator);
        window.addEventListener('resize', updateScrollIndicator);
        return () => {
            cancelAnimationFrame(frame);
            window.removeEventListener('resize', updateScrollIndicator);
        };
    }, [aiData, showOriginal, effectiveStatus, updateScrollIndicator]);

    const urgencyMeta = getUrgencyMeta(aiData?.urgency);
    const injuries = Array.isArray(aiData?.injuries) ? aiData.injuries : [];
    const mobility = aiData?.mobility && typeof aiData.mobility === 'object' ? aiData.mobility : null;
    const limitations = Array.isArray(aiData?.limitations) ? aiData.limitations : [];
    const showOverlay = isAnalyzing || !showOriginal;

    const renderOverlayContent = () => {
        if (effectiveStatus === 'PENDING') {
            return (
                <>
                    <div className="eap-scan-line" aria-hidden="true" />
                    <div className="eap-centered-state" role="status" aria-live="polite">
                        <Loader2 size={32} color="#47733A" className="eap-spin" />
                        <h3>Analyzing animal image</h3>
                        <p>Checking for a visible animal and preliminary signs of distress. You can continue filling in the form.</p>
                    </div>
                </>
            );
        }

        if (effectiveStatus === 'NON_ANIMAL') {
            return (
                <div className="eap-centered-state" role="alert">
                    <ShieldAlert size={36} color="#b91c1c" />
                    <h3>No animal detected</h3>
                    <p>
                        {aiData?.summary || 'This image does not appear to show a real animal.'}{' '}
                        Please remove it and upload a clear photograph of the animal.
                    </p>
                </div>
            );
        }

        if (effectiveStatus === 'INSUFFICIENT_INFORMATION') {
            return (
                <div className="eap-centered-state" role="status">
                    <AlertTriangle size={34} color="#a16207" />
                    <h3>Image unclear</h3>
                    <p>
                        {aiData?.summary || 'We could not clearly determine animal details from this photo.'}{' '}
                        Upload a clearer photo, or confirm manual verification below for an emergency report.
                    </p>
                    {limitations.length > 0 && (
                        <ul className="eap-limitations" style={{ textAlign: 'left', marginTop: '6px' }}>
                            {limitations.slice(0, 3).map((item, idx) => (
                                <li key={idx}>{item}</li>
                            ))}
                        </ul>
                    )}
                </div>
            );
        }

        if (effectiveStatus === 'FAILED' || effectiveStatus === 'TIMEOUT' || effectiveStatus === 'API_UNAVAILABLE') {
            return (
                <div className="eap-centered-state" role="status">
                    <Info size={34} color="#c2410c" />
                    <h3>AI screening unavailable</h3>
                    <p>
                        {aiData?.message || 'AI visual screening could not be completed right now.'}{' '}
                        You can retry analysis or confirm manual verification below to submit this emergency report.
                    </p>
                </div>
            );
        }

        // Completed assessment
        const mobilityText = mobility && isKnown(mobility.observation) ? mobility.observation : '';
        const distressText = isKnown(aiData?.visibleDistress) ? aiData.visibleDistress : '';

        return (
            <>
                <div className="eap-header">
                    <h3 className="eap-title">
                        <span className="eap-sparkle-badge" aria-hidden="true">
                            <Sparkles size={15} />
                        </span>
                        <span>AI Visual Screening</span>
                    </h3>
                    <span className={`eap-urgency-pill ${urgencyMeta.cls}`}>
                        {urgencyMeta.label}
                    </span>
                </div>

                <div
                    ref={bodyRef}
                    className="eap-body"
                    onScroll={updateScrollIndicator}
                    tabIndex={0}
                    aria-label="AI visual screening details"
                >
                    {isExpired && (
                        <div className="eap-expired-pill" role="alert">
                            <AlertTriangle size={13} />
                            <span>Assessment expired — click Re-analyze</span>
                        </div>
                    )}

                    {aiData?.summary && (
                        <p className="eap-summary">{aiData.summary}</p>
                    )}

                    {(isKnown(aiData?.animalType) || isKnown(aiData?.ageCategory)) && (
                        <div className="eap-meta-grid">
                            {isKnown(aiData?.animalType) && (
                                <div>
                                    <span className="eap-meta-label">Animal</span>
                                    <span className="eap-meta-value">
                                        {aiData.animalType}
                                        {isKnown(aiData?.breed) ? ` · ${aiData.breed}` : ''}
                                    </span>
                                </div>
                            )}
                            {isKnown(aiData?.ageCategory) && (
                                <div>
                                    <span className="eap-meta-label">Estimated age</span>
                                    <span className="eap-meta-value">{aiData.ageCategory}</span>
                                </div>
                            )}
                        </div>
                    )}

                    {injuries.length > 0 && (
                        <div className="eap-injury-panel">
                            <p className="eap-section-label">Visible injuries</p>
                            {injuries.map((inj, idx) => {
                                const tags = buildInjuryTags(inj);
                                return (
                                    <div key={idx} className="eap-injury-item">
                                        <div className="eap-injury-type">{inj.type || 'Observation'}</div>
                                        {isKnown(inj.location) && (
                                            <div className="eap-injury-location">{inj.location}</div>
                                        )}
                                        {tags.length > 0 && (
                                            <div className="eap-tag-row">
                                                {tags.map((tag) => (
                                                    <span key={tag.label} className={`eap-tag ${tag.cls}`}>{tag.label}</span>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {(mobilityText || distressText) && (
                        <div>
                            <h4 className="eap-section-heading">Mobility &amp; distress</h4>
                            {mobilityText && <p className="eap-section-text">{mobilityText}</p>}
                            {distressText && (
                                <p className="eap-section-text" style={mobilityText ? { marginTop: '4px' } : undefined}>
                                    {distressText}
                                </p>
                            )}
                        </div>
                    )}

                    {limitations.length > 0 && (
                        <div>
                            <h4 className="eap-section-heading">Assessment limitations</h4>
                            <ul className="eap-limitations">
                                {limitations.map((item, idx) => (
                                    <li key={idx}>{item}</li>
                                ))}
                            </ul>
                        </div>
                    )}

                    <hr className="eap-divider" />
                    <p className="eap-disclaimer">
                        {aiData?.disclaimer || 'AI-generated screening, not a veterinary diagnosis.'}
                    </p>
                </div>

                {hasMoreScroll && (
                    <div className="eap-scroll-hint" aria-hidden="true">
                        <ChevronsDown size={14} />
                        <span>Scroll to explore assessment</span>
                    </div>
                )}
            </>
        );
    };

    return (
        <div className="eap-wrapper">
            <div className={`eap-frame ${showOverlay ? 'showing-overlay' : ''}`}>
                <img src={imageSrc} alt="Uploaded animal preview" className="eap-image" />
                <div className={`eap-overlay ${showOverlay ? '' : 'hidden'}`} aria-hidden={!showOverlay}>
                    {renderOverlayContent()}
                </div>
            </div>

            <div className="eap-actions">
                <button
                    type="button"
                    className="eap-btn"
                    onClick={() => setShowOriginal((prev) => !prev)}
                    disabled={isAnalyzing}
                    aria-pressed={showOriginal && !isAnalyzing}
                >
                    {showOriginal ? <EyeOff size={15} /> : <Eye size={15} />}
                    <span>{showOriginal ? 'View analysis' : 'View original'}</span>
                </button>

                <div className="eap-actions-right">
                    <button
                        type="button"
                        className="eap-btn"
                        onClick={() => { setShowOriginal(false); onReanalyze(); }}
                        disabled={isAnalyzing}
                    >
                        <RefreshCw size={14} className={isAnalyzing ? 'eap-spin' : ''} />
                        <span>{isAnalyzing ? 'Analyzing...' : 'Re-analyze'}</span>
                    </button>
                    <button
                        type="button"
                        className="eap-btn eap-btn-danger"
                        onClick={onRemove}
                        aria-label="Remove uploaded image"
                    >
                        <Trash2 size={14} />
                        <span>Remove</span>
                    </button>
                </div>
            </div>
        </div>
    );
};

export default EmergencyImageAssessmentPreview;
