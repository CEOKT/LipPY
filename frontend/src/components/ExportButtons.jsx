import { Icon } from '../lib/icons.jsx'
import {
  segmentsToVtt,
  segmentsToSrt,
  segmentsToTxt,
  downloadBlob,
} from '../lib/formatters.js'

/**
 * Transkript dışa aktarım butonları — TXT / SRT / VTT.
 * Opsiyonel: clipUrl (canlı kayıt MP4'i) verilirse "Video İndir" de gösterir.
 *
 * Boş segmentler ([dudak yok] vb.) export'a dahil EDİLMEZ — temiz altyazı dosyası.
 */
export function ExportButtons({ segments, baseName = 'transkript', clipUrl = null }) {
  const real = (segments || []).filter((s) => !s.empty && s.text)
  const hasAny = real.length > 0

  const stamp = () => {
    const d = new Date()
    const pad = (n) => String(n).padStart(2, '0')
    return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`
  }

  const fname = (ext) => `${baseName}-${stamp()}.${ext}`

  const exportAs = (format) => {
    if (!hasAny) return
    const map = {
      txt: { content: segmentsToTxt(real), mime: 'text/plain' },
      srt: { content: segmentsToSrt(real), mime: 'application/x-subrip' },
      vtt: { content: segmentsToVtt(real), mime: 'text/vtt' },
    }
    const { content, mime } = map[format]
    downloadBlob(content, fname(format), mime)
  }

  if (!hasAny && !clipUrl) return null

  return (
    <div className="export-row" role="toolbar" aria-label="Dışa aktar">
      {hasAny && (
        <>
          <button
            type="button"
            className="btn btn-secondary btn-export"
            onClick={() => exportAs('txt')}
            title="Düz metin (.txt)"
          >
            {Icon.download} TXT
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-export"
            onClick={() => exportAs('srt')}
            title="Altyazı (.srt — video oynatıcılar)"
          >
            {Icon.download} SRT
          </button>
          <button
            type="button"
            className="btn btn-secondary btn-export"
            onClick={() => exportAs('vtt')}
            title="WebVTT (.vtt — web altyazısı)"
          >
            {Icon.download} VTT
          </button>
        </>
      )}
      {clipUrl && (
        <a
          href={clipUrl}
          download={fname('mp4')}
          className="btn btn-secondary btn-export"
          title="Kaydı MP4 olarak indir"
        >
          {Icon.download} VİDEO
        </a>
      )}
    </div>
  )
}
