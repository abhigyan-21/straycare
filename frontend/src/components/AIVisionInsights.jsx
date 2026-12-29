import React, { useState } from 'react';
import {
    Sparkles,
    AlertCircle,
    ShieldAlert,
    Info,
    ChevronDown,
    ChevronUp,
} from 'lucide-react';
import '../styles/AIVisionInsights.css';

const formatFieldLabel = (key) => {
    if (!key) return '';
    return String(key)
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/[_-]+/g, ' ')
        .trim()
        .replace(/\b\w/g, (c) => c.toUpperCase());
};

const isKnown = (val) => {
    if (val === null || val === undefined || val === '') return false;
    const str = String(val).trim().toLowerCase();
    return str !== 'unknown' && str !== 'none' && str !== 'n/a';
};

const getUrgencyMeta = (urgency) => {
    const u = String(urgency || '').trim().toUpperCase();
    if (u === 'CRITICAL') return { label: 'Critical', cls: 'avi-urgency-critical', Icon: ShieldAlert };
    if (u === 'HIGH') return { label: 'High', cls: 'avi-urgency-high', Icon: ShieldAlert };
    if (u === 'MEDIUM') return { label: 'Medium', cls: 'avi-urgency-medium', Icon: AlertCircle };
    if (u === 'LOW') return { label: 'Low', cls: 'avi-urgency-low', Icon: Info };
    return { label: 'Unknown', cls: 'avi-urgency-unknown', Icon: Info };
};

const buildInjuryTags = (inj) => {
    const tags = [];
    if (inj.bleeding === 'YES') tags.push({ label: 'Bleeding suspected', cls: 'avi-tag-danger' });
    if (inj.swelling === 'YES') tags.push({ label: 'Swelling observed', cls: 'avi-tag-warning' });
    if (inj.openWound === 'YES') tags.push({ label: 'Open wound', cls: 'avi-tag-danger' });
    if (inj.abnormalPosition === 'YES') tags.push({ label: 'Abnormal positioning', cls: 'avi-tag-warning' });
    if (inj.confidenceLabel && inj.confidenceLabel !== 'UNKNOWN') {
        tags.push({
            label: `${inj.confidenceLabel.charAt(0) + inj.confidenceLabel.slice(1).toLowerCase()} confidence`,
            cls: 'avi-tag-positive',
        });
    }
    return tags;
};

const AIVisionInsights = ({ aiData, defaultExpanded = false }) => {
    const [expanded, setExpanded] = useState(defaultExpanded);

    if (!aiData || typeof aiData !== 'object') return null;

    const status = String(aiData.assessmentStatus || aiData.status || '').toUpperCase();

    if (status === 'PENDING') {
        return (
            <div className="avi-card avi-pending" role="status">
                <Sparkles size={15} />
                <span>AI is analyzing this report...</span>
            </div>
        );
    }

    if (status === 'FAILED' || status === 'TIMEOUT' || status === 'API_UNAVAILABLE') {
        return (
            <div className="avi-card avi-failed" role="status">
                <AlertCircle size={16} style={{ flexShrink: 0, marginTop: '2px' }} />
                <span>{aiData.message || 'AI visual screening could not be completed. Manual verification required.'}</span>
            </div>
        );
    }

    if (status === 'NON_ANIMAL' || status === 'INSUFFICIENT_INFORMATION') {
        const isNonAnimal = status === 'NON_ANIMAL';
        const limitations = Array.isArray(aiData.limitations) ? aiData.limitations : [];
        return (
            <div className="avi-card avi-warning" role="status">
                <div className="avi-header">
                    <span className="avi-title">
                        <span className="avi-sparkle avi-sparkle-manual" aria-hidden="true">
                            <Info size={14} />
                        </span>
                        <span>{isNonAnimal ? 'No Animal Detected' : 'Manual Verification Required'}</span>
                    </span>
                </div>
                {aiData.summary && <p className="avi-summary">{aiData.summary}</p>}
                {limitations.length > 0 && (
                    <ul className="avi-limitations">
                        {limitations.map((item, idx) => (
                            <li key={idx}>{item}</li>
                        ))}
                    </ul>
                )}
                <p className="avi-disclaimer">
                    {aiData.disclaimer || 'AI-generated visual screening only — not a veterinary diagnosis.'}
                </p>
            </div>
        );
    }

    // Completed structured assessment (with fallback support for legacy flat records)
    const urgencyRaw = aiData.urgency || aiData['overall urgency based on visible evidence'] || 'UNKNOWN';
    const urgencyMeta = getUrgencyMeta(urgencyRaw);
    const UrgencyIcon = urgencyMeta.Icon;
    const isManual = aiData.verificationMode === 'MANUAL_VERIFICATION_REQUIRED';

    const injuries = Array.isArray(aiData.injuries) ? aiData.injuries : [];
    const primaryInjury = injuries[0] || null;
    const mobility = aiData.mobility && typeof aiData.mobility === 'object' ? aiData.mobility : null;
    const limitations = Array.isArray(aiData.limitations) ? aiData.limitations : [];

    const isStructured = 'injuryDetected' in aiData || Array.isArray(aiData.injuries) || typeof aiData.mobility === 'object';
    const reservedKeys = new Set([
        'status', 'assessmentStatus', 'urgency', 'overall urgency based on visible evidence',
        'summary', 'injuries', 'injuryDetected', 'mobility', 'limitations',
        'disclaimer', 'modelUsed', 'animalType', 'breed', 'ageCategory', 'visibleDistress',
        'verificationMode', 'manualVerificationConfirmed', 'imageBasedOnly',
    ]);

    const legacyEntries = !isStructured
        ? Object.entries(aiData).filter(([key, value]) => !reservedKeys.has(key) && typeof value !== 'object' && isKnown(value))
        : [];

    const hasDetails =
        injuries.length > 0 ||
        (mobility && isKnown(mobility.observation)) ||
        isKnown(aiData.visibleDistress) ||
        isKnown(aiData.breed) ||
        limitations.length > 0 ||
        legacyEntries.length > 0;

    return (
        <div className="avi-card">
            <div className="avi-header">
                <span className="avi-title">
                    <span className={`avi-sparkle ${isManual ? 'avi-sparkle-manual' : ''}`} aria-hidden="true">
                        <Sparkles size={14} />
                    </span>
                    <span>{isManual ? 'Manual Verification Required' : 'AI Visual Screening'}</span>
                </span>
                <span className="avi-badge-group">
                    <span className={`avi-urgency ${urgencyMeta.cls}`}>
                        <UrgencyIcon size={12} />
                        {urgencyMeta.label} urgency
                    </span>
                </span>
            </div>

            {aiData.summary && (
                <p className="avi-summary">{aiData.summary}</p>
            )}

            {(isKnown(aiData.animalType) || isKnown(aiData.ageCategory) || primaryInjury) && (
                <div className="avi-compact-meta">
                    {isKnown(aiData.animalType) && (
                        <span>Animal: <strong>{aiData.animalType}</strong></span>
                    )}
                    {isKnown(aiData.ageCategory) && (
                        <span>Age: <strong>{aiData.ageCategory}</strong></span>
                    )}
                    {primaryInjury && isKnown(primaryInjury.type) && (
                        <span>Primary injury: <strong>{primaryInjury.type}</strong></span>
                    )}
                </div>
            )}

            {hasDetails && (
                <button
                    type="button"
                    className="avi-toggle-btn"
                    onClick={() => setExpanded((prev) => !prev)}
                    aria-expanded={expanded}
                >
                    {expanded ? <ChevronUp size={15} /> : <ChevronDown size={15} />}
                    <span>{expanded ? 'Hide Detailed AI Assessment' : 'View Detailed AI Assessment'}</span>
                </button>
            )}

            {expanded && (
                <div className="avi-details">
                    {(isKnown(aiData.breed) || isKnown(aiData.visibleDistress)) && (
                        <div className="avi-meta-grid">
                            {isKnown(aiData.breed) && (
                                <div>
                                    <span className="avi-field-label">Possible breed</span>
                                    <span className="avi-field-value">{aiData.breed}</span>
                                </div>
                            )}
                            {isKnown(aiData.visibleDistress) && (
                                <div>
                                    <span className="avi-field-label">Visible distress</span>
                                    <span className="avi-field-value" style={{ textTransform: 'none', fontWeight: 500 }}>
                                        {aiData.visibleDistress}
                                    </span>
                                </div>
                            )}
                        </div>
                    )}

                    {mobility && isKnown(mobility.observation) && (
                        <div className="avi-injury-panel">
                            <p className="avi-panel-title">
                                Mobility observation{mobility.confidenceLabel && mobility.confidenceLabel !== 'UNKNOWN' ? ` (${mobility.confidenceLabel.toLowerCase()} confidence)` : ''}
                            </p>
                            <p className="avi-summary" style={{ margin: 0 }}>{mobility.observation}</p>
                        </div>
                    )}

                    {injuries.length > 0 && (
                        <div className="avi-injury-panel">
                            <p className="avi-panel-title">Visible injury observations ({injuries.length})</p>
                            {injuries.map((inj, idx) => {
                                const tags = buildInjuryTags(inj);
                                return (
                                    <div key={idx} className="avi-injury-item">
                                        <div className="avi-injury-head">{inj.type || 'Observation'}</div>
                                        {isKnown(inj.location) && (
                                            <div className="avi-injury-loc">{inj.location}</div>
                                        )}
                                        {tags.length > 0 && (
                                            <div className="avi-tag-row">
                                                {tags.map((tag) => (
                                                    <span key={tag.label} className={`avi-tag ${tag.cls}`}>{tag.label}</span>
                                                ))}
                                            </div>
                                        )}
                                    </div>
                                );
                            })}
                        </div>
                    )}

                    {legacyEntries.length > 0 && (
                        <div className="avi-meta-grid">
                            {legacyEntries.map(([key, value]) => (
                                <div key={key}>
                                    <span className="avi-field-label">{formatFieldLabel(key)}</span>
                                    <span className="avi-field-value" style={{ textTransform: 'none', fontWeight: 500 }}>
                                        {String(value)}
                                    </span>
                                </div>
                            ))}
                        </div>
                    )}

                    {limitations.length > 0 && (
                        <div>
                            <span className="avi-field-label">Assessment limitations</span>
                            <ul className="avi-limitations">
                                {limitations.map((item, idx) => (
                                    <li key={idx}>{item}</li>
                                ))}
                            </ul>
                        </div>
                    )}

                    <p className="avi-disclaimer">
                        {aiData.disclaimer || 'AI-generated visual screening only — not a veterinary diagnosis. Always have a qualified veterinarian evaluate the animal.'}
                    </p>
                </div>
            )}
        </div>
    );
};

export default AIVisionInsights;
