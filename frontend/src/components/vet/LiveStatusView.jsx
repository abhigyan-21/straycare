import React from 'react';
import { useNavigate } from 'react-router-dom';
import '../../styles/vet/VetDashboard.css';
import { Inbox } from 'lucide-react';
import AIVisionInsights from '../AIVisionInsights';
import '../../styles/RescueReportCard.css';

function LiveStatusView({ rescues, title = "current pet being rescued" }) {
    const navigate = useNavigate();
    const getStatusClass = (status) => {
        const s = (status || '').toLowerCase();
        if (s === 'reported')               return 'status-reported';
        if (s === 'assigned')               return 'status-assigned';
        if (s === 'on the way to pickup')   return 'status-pickup';
        if (s === 'on the way to clinic')   return 'status-transit';
        if (s === 'rescued')                return 'status-rescued';
        if (s === 'treated')                return 'status-treated';
        if (s === 'adopted')                return 'status-adopted';
        // Legacy labels
        if (s.includes('transit'))          return 'status-transit';
        if (s.includes('clinic'))           return 'status-transit';
        if (s.includes('pickup'))           return 'status-pickup';
        return 'status-reported';
    };

    return (
        <div className="main-rescue-section">
            <h1 className="section-title">{title}</h1>
            <div className="rescues-scroll-wrapper">
                <div className="rescues-container">
                    {rescues && rescues.length > 0 ? (
                        rescues.map((rescue) => (
                            <div key={rescue.id} className="rrc-card">
                                <div className="rrc-top">
                                    <div className="rrc-media">
                                        {rescue.image ? (
                                            <img src={rescue.image} alt="Rescued pet" />
                                        ) : (
                                            <span>No image</span>
                                        )}
                                    </div>

                                    <div className="rrc-details">
                                        <div className="rrc-field">
                                            <span className="rrc-label">Report ID</span>
                                            <p className="rrc-value">{rescue.displayId || rescue.id}</p>
                                        </div>
                                        <div className="rrc-field">
                                            <span className="rrc-label">Report</span>
                                            <p className="rrc-value">{rescue.description}</p>
                                        </div>
                                    </div>

                                    <div className="rrc-actions">
                                        <div className="status-label">status</div>
                                        <div
                                            className={`status-badge ${getStatusClass(rescue.status)}`}
                                            onClick={() => navigate(`/vet/tracking/${rescue.id}`)}
                                            style={{ cursor: 'pointer' }}
                                            title="Click to track live"
                                        >
                                            {rescue.status}
                                        </div>
                                    </div>
                                </div>

                                {rescue.aiVisionData && (
                                    <div className="rrc-ai-section">
                                        <AIVisionInsights aiData={rescue.aiVisionData} defaultExpanded={false} />
                                    </div>
                                )}
                            </div>
                        ))
                    ) : (
                        <div className="rescue-card-white" style={{ justifyContent: 'center', alignItems: 'center', flexDirection: 'column', gap: '15px' }}>
                            <Inbox size={48} color="#999" style={{ strokeWidth: 1.5 }} />
                            <div style={{ display: 'flex', flexDirection: 'column', alignItems: 'center', gap: '5px' }}>
                                <div style={{ fontSize: '1.4rem', color: '#333', fontWeight: '700' }}>
                                    No current rescue
                                </div>
                                <div style={{ fontSize: '1rem', color: '#888', fontWeight: '400' }}>
                                    All reported strays have been safely rescued and treated.
                                </div>
                            </div>
                        </div>
                    )}
                </div>
            </div>
        </div>
    );
}

export default LiveStatusView;
