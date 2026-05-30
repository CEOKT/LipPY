import { Icon } from '../lib/icons.jsx'

function LipyLogoMark() {
  return (
    <svg
      width="42"
      height="42"
      viewBox="0 0 64 64"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
    >
      {/* sol ok / chevron */}
      <path
        d="M22 14 L8 32 L22 50"
        stroke="var(--accent)"
        strokeWidth="6"
        strokeLinecap="round"
        strokeLinejoin="round"
        fill="none"
      />
      {/* dalga / ekolayzer çubukları */}
      <rect x="28" y="26" width="4" height="12" rx="2" fill="var(--accent)" />
      <rect x="35" y="20" width="4" height="24" rx="2" fill="var(--accent-soft)" />
      <rect x="42" y="14" width="4" height="36" rx="2" fill="var(--accent)" />
      <rect x="49" y="22" width="4" height="20" rx="2" fill="var(--accent-soft)" />
      <rect x="56" y="28" width="4" height="8" rx="2" fill="var(--accent)" />
    </svg>
  )
}

export function Header({ health, theme, setTheme }) {
  const statusOk = health?.status === 'ok'
  const statusDown = health?.status === 'down'
  const statusLabel = statusOk
    ? (health.device === 'cuda' ? 'GPU' : 'CPU')
    : statusDown
    ? 'Offline'
    : '...'

  return (
    <header className="app-header">
      <div className="header-inner">
        <div className="brand">
          <LipyLogoMark />
          <div className="brand-text">
            <div className="brand-title">Lipy</div>
            <div className="brand-subtitle">VİDEO VE DUDAK ANALİZİ</div>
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
