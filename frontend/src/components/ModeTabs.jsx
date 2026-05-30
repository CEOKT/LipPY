import { Icon } from '../lib/icons.jsx'

/**
 * 2-mode sekme seçici — Video Yükle / Canlı Çekim.
 *
 * Props:
 *   mode: 'video' | 'live'
 *   setMode(m)
 */
export function ModeTabs({ mode, setMode }) {
  const tabs = [
    { id: 'video', label: 'Video Yükle', icon: Icon.upload },
    { id: 'live', label: 'Canlı Çekim', icon: Icon.camera },
  ]

  return (
    <nav className="mode-tabs" aria-label="Tahmin modu">
      {tabs.map((t) => (
        <button
          key={t.id}
          type="button"
          className={`mode-tab ${mode === t.id ? 'active' : ''}`}
          onClick={() => setMode(t.id)}
          aria-pressed={mode === t.id}
        >
          <span className="mode-tab-icon">{t.icon}</span>
          <span className="mode-tab-label">
            <strong>{t.label}</strong>
          </span>
        </button>
      ))}
    </nav>
  )
}
