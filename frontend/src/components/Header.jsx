import { Icon } from '../lib/icons.jsx'

function VoraLogoMark() {
  return (
    <svg
      width="44"
      height="44"
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      <defs>
        <linearGradient id="vora-grad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0%" stopColor="#a78bfa" />
          <stop offset="55%" stopColor="#8b5cf6" />
          <stop offset="100%" stopColor="#14e0c8" />
        </linearGradient>
        <radialGradient id="vora-shine" cx="0.3" cy="0.3" r="0.7">
          <stop offset="0%" stopColor="rgba(255,255,255,0.6)" />
          <stop offset="60%" stopColor="rgba(255,255,255,0)" />
        </radialGradient>
      </defs>
      {/* yuvarlak köşeli orb */}
      <rect x="4" y="4" width="56" height="56" rx="16" fill="url(#vora-grad)" />
      {/* iç parıltı */}
      <rect x="4" y="4" width="56" height="56" rx="16" fill="url(#vora-shine)" />
      {/* dudak / ses dalgası — beyaz parlama */}
      <path
        d="M16 36 Q22 28 32 28 Q42 28 48 36"
        stroke="white"
        strokeWidth="3.5"
        strokeLinecap="round"
        fill="none"
        opacity="0.95"
      />
      <path
        d="M20 40 Q26 34 32 34 Q38 34 44 40"
        stroke="white"
        strokeWidth="2.5"
        strokeLinecap="round"
        fill="none"
        opacity="0.55"
      />
    </svg>
  )
}

export function Header({ health, theme, setTheme }) {
  const statusOk = health?.status === 'ok'
  const statusDown = health?.status === 'down'
  const statusLabel = statusOk
    ? `Sunucu bağlı · ${health.device === 'cuda' ? 'GPU' : 'CPU'}`
    : statusDown
    ? 'Sunucu kapalı'
    : 'Bağlanıyor…'

  return (
    <header className="app-header">
      <div className="header-inner">
        <div className="brand">
          <VoraLogoMark />
          <div className="brand-text">
            <div className="brand-title">Vora</div>
            <div className="brand-subtitle">TÜRKÇE DUDAK OKUMA</div>
          </div>
        </div>

        <div className="header-actions">
          <span
            className={`status-chip ${statusOk ? 'ok' : statusDown ? 'err' : ''}`}
            title={statusOk
              ? `Bağlandı: ${health.device?.toUpperCase()} ${health.gpu || ''}`.trim()
              : 'Backend erişilemez'}
          >
            <span className="status-dot" />
            {statusLabel}
          </span>
          <button
            type="button"
            className="theme-toggle"
            onClick={() => setTheme(theme === 'dark' ? 'light' : 'dark')}
            aria-label="Tema değiştir"
          >
            {theme === 'dark' ? Icon.sun : Icon.moon}
            {theme === 'dark' ? 'Açık' : 'Koyu'}
          </button>
        </div>
      </div>
    </header>
  )
}
