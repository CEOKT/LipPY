import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../lib/icons.jsx'
import { formatDuration } from '../lib/formatters.js'
import { startLongJob, streamJob, API_BASE } from '../lib/api.js'
import { ExportButtons } from '../components/ExportButtons.jsx'

/**
 * Mode B — Canlı Çekim (webcam → batch VAD-chunk pipeline; Video Yükle ile aynı).
 *
 * NOT (önemli): av-fusion modeli gerçek real-time için uygun değil — temiz,
 * konuşma-hizalı ses segmentleri gerekiyor. 5sn sabit parçalar sesi bozup
 * video-only çöplüğe (dudak halüsinasyonu) düşürüyordu. Bu yüzden:
 *   Kayıt tamamlanır → tüm klip /api/infer_long'a gider → silero-VAD ile
 *   konuşmalar ≤10sn temiz segmentlere bölünür → av-fusion + KenLM ile tutarlı çıktı.
 * Altyazı DURDUR'dan sonra gelir ama DOĞRU olur (kanıtlanmış kalite).
 *
 * Korunan UI: sıcak önizleme, ayna toggle, config chip, replay + chunk senkronu.
 */
const MAX_RECORD_MS = 60000 // güvenlik tavanı (60 sn)

export function LiveCaptureMode({ models, setToast }) {
  const videoRef = useRef(null)   // canlı önizleme (muted, srcObject = webcam)
  const playerRef = useRef(null)  // replay (sesli, src = MP4) — AYRI element
  const streamRef = useRef(null)
  const recorderRef = useRef(null)
  const closeStreamRef = useRef(null)
  const transcriptRef = useRef(null)
  const autoStopRef = useRef(null)
  const elapsedRef = useRef(null)
  const recordedUrlRef = useRef(null)

  const [useAudio, setUseAudio] = useState(true)
  const [decodeMode, setDecodeMode] = useState('beam_lm')
  const [flipView, setFlipView] = useState(true)
  const [audioCaptured, setAudioCaptured] = useState(null)

  // runState: idle | recording | processing | done
  const [runState, setRunState] = useState('idle')
  const [segments, setSegments] = useState([])
  const [jobPhase, setJobPhase] = useState(null)
  const [jobProgress, setJobProgress] = useState(0)
  const [jobError, setJobError] = useState(null)
  const [error, setError] = useState(null)
  const [requesting, setRequesting] = useState(false)
  const [elapsed, setElapsed] = useState(0)
  const [videoTime, setVideoTime] = useState(0)
  const [playUrl, setPlayUrl] = useState(null)

  const availableModels = useMemo(() => models.filter((m) => m.available), [models])
  const model = useAudio ? 'av-fusion' : 'video'
  const modelAvailable = availableModels.some((m) => m.id === model)

  const fastDecode = 'greedy'
  const fullDecode = 'beam_lm'
  const modelTier = decodeMode === fastDecode ? 'fast' : 'full'
  const setModelTier = (tier) => setDecodeMode(tier === 'fast' ? fastDecode : fullDecode)

  const modelLabel = useAudio ? 'AV-Fusion · ses + dudak' : 'Video · sadece dudak'
  const decodeLabel = modelTier === 'fast' ? 'Hızlı (greedy)' : 'Bağlamlı (KenLM)'

  const getSupportedMime = () => {
    const candidates = [
      'video/webm;codecs=vp9,opus',
      'video/webm;codecs=vp8,opus',
      'video/webm;codecs=vp9',
      'video/webm;codecs=vp8',
      'video/webm',
    ]
    for (const c of candidates) {
      if (typeof MediaRecorder !== 'undefined' && MediaRecorder.isTypeSupported(c)) return c
    }
    return null
  }

  // Kamerayı sıcak tut (önizleme sürekli açık → kayıt anında başlar)
  const ensureStream = useCallback(async () => {
    const needAudio = useAudio
    const cur = streamRef.current
    if (cur && cur.getVideoTracks().some((t) => t.readyState === 'live')) {
      const hasAudio = cur.getAudioTracks().length > 0
      if (hasAudio === needAudio) return cur
      cur.getTracks().forEach((t) => t.stop())
      streamRef.current = null
    }
    const stream = await navigator.mediaDevices.getUserMedia({
      video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 25 }, facingMode: 'user' },
      audio: needAudio,
    })
    streamRef.current = stream
    const aTracks = stream.getAudioTracks()
    setAudioCaptured(needAudio ? (aTracks.length > 0 && aTracks[0].enabled && aTracks[0].readyState === 'live') : null)
    const v = videoRef.current
    if (v) {
      v.srcObject = stream
      v.muted = true
      v.controls = false
      v.removeAttribute('src')
      v.play?.().catch(() => {})
    }
    return stream
  }, [useAudio])

  useEffect(() => {
    if (runState !== 'idle') return
    let cancelled = false
    ensureStream().catch((e) => { if (!cancelled) setError(`Webcam erişimi reddedildi: ${e.message}`) })
    return () => { cancelled = true }
  }, [runState, ensureStream])

  const clearRecTimers = () => {
    if (autoStopRef.current) { clearTimeout(autoStopRef.current); autoStopRef.current = null }
    if (elapsedRef.current) { clearInterval(elapsedRef.current); elapsedRef.current = null }
  }

  const stopWebcam = useCallback(() => {
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    const v = videoRef.current
    if (v) v.srcObject = null
  }, [])

  const cleanup = useCallback(() => {
    clearRecTimers()
    closeStreamRef.current?.()
    try { if (recorderRef.current?.state === 'recording') recorderRef.current.stop() } catch { /* ignore */ }
    streamRef.current?.getTracks().forEach((t) => t.stop())
    streamRef.current = null
    recorderRef.current = null
  }, [])

  useEffect(() => () => {
    cleanup()
    if (recordedUrlRef.current) URL.revokeObjectURL(recordedUrlRef.current)
  }, [cleanup])

  // ─── Kayıt (tek sürekli recorder → tüm klip) ────────────
  const start = async () => {
    setError(null); setJobError(null); setSegments([])
    const mime = getSupportedMime()
    if (!mime) { setError('Tarayıcı WebM/MediaRecorder desteklemiyor'); return }
    setRequesting(true)
    try { await ensureStream() } catch (e) {
      setError(`Webcam erişimi reddedildi: ${e.message}`); setRequesting(false); return
    }
    setRequesting(false)
    setRunState('recording')
    setElapsed(0)

    let rec
    try {
      rec = new MediaRecorder(streamRef.current, { mimeType: mime, videoBitsPerSecond: 2_000_000 })
    } catch (e) {
      setError(`MediaRecorder başlatılamadı: ${e.message}`); cleanup(); setRunState('idle'); return
    }
    const chunks = []
    rec.ondataavailable = (e) => { if (e.data.size > 0) chunks.push(e.data) }
    rec.onstop = () => {
      clearRecTimers()
      if (!chunks.length) { setRunState('idle'); return }
      const blob = new Blob(chunks, { type: mime })
      // ─── TANI: kaydedilen blob'un ses durumunu raporla ───
      console.log('[ses-tani:kayit-bitti]', {
        mime,
        blob_size_kb: Math.round(blob.size / 1024),
        chunk_count: chunks.length,
        stream_audio_tracks: streamRef.current?.getAudioTracks().length || 0,
        audio_track_enabled: streamRef.current?.getAudioTracks()[0]?.enabled,
        audio_track_muted: streamRef.current?.getAudioTracks()[0]?.muted,
        audio_track_label: streamRef.current?.getAudioTracks()[0]?.label,
      })
      stopWebcam()
      const file = new File([blob], 'canli-kayit.webm', { type: mime })
      submitJob(file)
    }
    recorderRef.current = rec
    rec.start()
    elapsedRef.current = setInterval(() => setElapsed((s) => s + 1), 1000)
    autoStopRef.current = setTimeout(() => {
      if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
    }, MAX_RECORD_MS)
  }

  const stopRecording = () => {
    clearRecTimers()
    if (recorderRef.current?.state === 'recording') recorderRef.current.stop()
  }

  // ─── Batch VAD pipeline (Video Yükle ile birebir) ───────
  const submitJob = async (file) => {
    setRunState('processing')
    setJobPhase('upload'); setJobProgress(0); setSegments([]); setJobError(null)
    try {
      const { job_id } = await startLongJob({ file, model, decodeMode })
      const close = streamJob(
        job_id,
        (ev) => {
          if (ev.phase) setJobPhase(ev.phase)
          if (typeof ev.progress === 'number') setJobProgress(ev.progress)
          if (ev.partial_segments?.length) setSegments((s) => [...s, ...ev.partial_segments])
          if (ev.status === 'done') {
            if (Array.isArray(ev.transcript) && ev.transcript.length) setSegments(ev.transcript)
            // Replay'i temiz MP4'ten oynat (ses + doğru süre)
            setPlayUrl(`${API_BASE}/api/jobs/${job_id}/clip.mp4`)
            setRunState('done')
          }
          if (ev.status === 'error') {
            setJobError(ev.error || 'Bilinmeyen hata'); setRunState('done')
            setToast({ type: 'error', message: ev.error || 'İşlem başarısız' })
          }
          if (ev.status === 'canceled') setRunState('done')
        },
        (err) => console.error('SSE err', err),
      )
      closeStreamRef.current = close
    } catch (e) {
      setJobError(e.message || 'Backend erişilemez'); setRunState('done')
      setToast({ type: 'error', message: e.message || 'Backend erişilemez' })
    }
  }

  const cancelJob = () => { closeStreamRef.current?.(); setRunState('done') }

  const resetForNew = () => {
    cleanup()
    if (recordedUrlRef.current) { URL.revokeObjectURL(recordedUrlRef.current); recordedUrlRef.current = null }
    // Replay elementi (varsa) ve canlı önizleme — temizle
    if (playerRef.current) playerRef.current.pause?.()
    if (videoRef.current) videoRef.current.srcObject = null
    setSegments([]); setJobError(null); setError(null); setPlayUrl(null)
    setVideoTime(0); setJobPhase(null); setJobProgress(0); setElapsed(0)
    setRunState('idle')
  }

  // ─── Replay: AYRI <video> elementi (sesli MP4 oynatır) ─────
  useEffect(() => {
    const v = playerRef.current
    if (!v || runState !== 'done' || !playUrl) return
    v.muted = false
    v.volume = 1

    // ─── SES TANISI — tarayıcı konsolundan kök neden kanıtlanır ───
    const probe = (tag) => {
      const a = v.audioTracks
      console.log(`[ses-tani:${tag}]`, {
        muted: v.muted,
        volume: v.volume,
        defaultMuted: v.defaultMuted,
        readyState: v.readyState,
        duration: v.duration,
        audioTracks_count: a ? a.length : 'API_YOK',
        audioTracks_enabled: a && a[0] ? a[0].enabled : null,
        webkitAudioDecodedByteCount: v.webkitAudioDecodedByteCount,
        mozHasAudio: v.mozHasAudio,
        src: v.currentSrc,
      })
    }
    const onLoaded = () => probe('loadedmetadata')
    const onCanPlay = () => probe('canplay')
    const onPlaying = () => probe('playing')
    const onVol = () => console.log('[ses-tani:volumechange]', { muted: v.muted, volume: v.volume })
    v.addEventListener('loadedmetadata', onLoaded)
    v.addEventListener('canplay', onCanPlay)
    v.addEventListener('playing', onPlaying)
    v.addEventListener('volumechange', onVol)

    const onTime = () => setVideoTime(v.currentTime || 0)
    v.addEventListener('timeupdate', onTime)
    v.addEventListener('seeking', onTime)
    probe('mount')
    return () => {
      v.removeEventListener('loadedmetadata', onLoaded)
      v.removeEventListener('canplay', onCanPlay)
      v.removeEventListener('playing', onPlaying)
      v.removeEventListener('volumechange', onVol)
      v.removeEventListener('timeupdate', onTime)
      v.removeEventListener('seeking', onTime)
    }
  }, [runState, playUrl])

  const activeSegIdx = (() => {
    if (segments.length === 0) return -1
    const t = videoTime
    const idx = segments.findIndex((s) => t >= s.start && t <= s.end)
    if (idx >= 0) return idx
    const before = segments.findIndex((s) => s.start > t)
    return before > 0 ? before - 1 : segments.length - 1
  })()

  useEffect(() => {
    if (activeSegIdx < 0) return
    const el = transcriptRef.current?.querySelector(`[data-seg="${activeSegIdx}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeSegIdx])

  const phaseLabel = (() => {
    if (jobPhase === 'upload') return 'Kayıt sunucuya yükleniyor…'
    if (jobPhase === 'tracking') return 'Ses analizi ve segment çıkarımı…'
    if (jobPhase === 'inference') return `Chunk işleniyor (${segments.length} segment)…`
    return 'İşleniyor…'
  })()

  const isBusy = runState === 'processing'

  return (
    <div className="mode-grid">
      <div className="left-stack">
        <div className="video-wrap">
          <section className="card video-card">
            <div className="live-video-container">
              {runState === 'done' && playUrl ? (
                /* Replay: SIFIRDAN mount eden ayrı element — muted bayrağı kalıntısı yok,
                   src doğrudan MP4 → ses garanti, kontroller düz */
                <video
                  key={playUrl}
                  ref={playerRef}
                  src={playUrl}
                  controls
                  playsInline
                  preload="auto"
                  className="live-video"
                  style={{ transform: 'none' }}
                />
              ) : (
                /* Canlı önizleme: muted srcObject — yankı olmasın */
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  className="live-video"
                  style={{ transform: flipView ? 'scaleX(-1)' : 'none' }}
                />
              )}
              {runState === 'recording' && (
                <span className="live-indicator live-indicator-float">
                  <span className="live-dot" /> {elapsed}s
                </span>
              )}
              <div className="live-caption-overlay">
                {runState === 'recording' ? (
                  <div className="caption pending">Konuşun · bitince DURDUR</div>
                ) : runState === 'processing' ? (
                  <div className="caption pending">{phaseLabel}</div>
                ) : null}
              </div>
            </div>
          </section>
        </div>

        {runState === 'idle' && (
          <section className="options-row" aria-label="Canlı çekim seçenekleri">
            <div className="control-group">
              <span className="control-label">Ses Kullanımı</span>
              <label className={`switch ${useAudio ? 'on' : 'off'}`}>
                <input type="checkbox" checked={useAudio} onChange={(e) => setUseAudio(e.target.checked)} />
                <span className="switch-track"><span className="switch-thumb" /></span>
              </label>
            </div>
            <div className="control-group">
              <span className="control-label">Model Tipi</span>
              <div className="segmented" role="tablist" aria-label="Model tipi">
                <button type="button" role="tab" aria-selected={modelTier === 'fast'}
                  className={`segmented-option ${modelTier === 'fast' ? 'active' : ''}`}
                  onClick={() => setModelTier('fast')}>Hızlı</button>
                <button type="button" role="tab" aria-selected={modelTier === 'full'}
                  className={`segmented-option ${modelTier === 'full' ? 'active' : ''}`}
                  onClick={() => setModelTier('full')}>Bağlamlı</button>
              </div>
            </div>
            <div className="control-group">
              <span className="control-label">Görüntüyü Aynala</span>
              <label className={`switch ${flipView ? 'on' : 'off'}`}>
                <input type="checkbox" checked={flipView} onChange={(e) => setFlipView(e.target.checked)} />
                <span className="switch-track"><span className="switch-thumb" /></span>
              </label>
            </div>
          </section>
        )}

        <section className="bottom-strip" aria-label="Durum ve eylem">
          <div className="bottom-info">
            {runState === 'idle' && (
              <span className="bottom-info-meta">
                {useAudio ? 'Sesli mod (av-fusion)' : 'Sessiz mod (sadece dudak)'} · konuşmalar otomatik bölünür
                {audioCaptured === false && ' · ⚠ mikrofon yakalanamadı'}
                {audioCaptured === true && ' · 🎤 mikrofon hazır'}
              </span>
            )}
            {runState === 'recording' && <span className="bottom-info-meta">Kayıtta · {elapsed}s · bitince DURDUR</span>}
            {runState === 'processing' && <span className="bottom-info-meta">{phaseLabel}</span>}
            {runState === 'done' && (
              <span className="bottom-info-meta">{segments.length > 0 ? `${segments.length} segment` : 'Bitti'}</span>
            )}
          </div>

          <div className="bottom-action">
            {runState === 'idle' && (
              <button type="button" className="btn-pill-start" onClick={start} disabled={requesting || !modelAvailable}>
                {requesting ? (<><span className="spinner" /> WEBCAM…</>) : (<>{Icon.record}<span>KAYIT BAŞLAT</span></>)}
              </button>
            )}
            {runState === 'recording' && (
              <button type="button" className="btn-pill-start danger" onClick={stopRecording}>
                {Icon.stop}<span>DURDUR</span>
              </button>
            )}
            {runState === 'processing' && (
              <button type="button" className="btn-pill-start danger" onClick={cancelJob}>
                {Icon.stop}<span>İPTAL</span>
              </button>
            )}
            {runState === 'done' && (
              <button type="button" className="btn-pill-start" onClick={resetForNew}>
                {Icon.record}<span>YENİ KAYIT</span>
              </button>
            )}
          </div>
        </section>

        {error && (<div className="alert alert-error">{Icon.alert}<div>{error}</div></div>)}
      </div>

      <div className="right-panel">
        <section className="card transcript-card">
          <div className="card-header transcript-header">
            <h2 className="card-title">Derin Analiz ve Transkript</h2>
            {(segments.some((s) => !s.empty && s.text) || (runState === 'done' && playUrl)) && !isBusy && (
              <ExportButtons
                segments={segments}
                clipUrl={runState === 'done' ? playUrl : null}
                baseName="canli-kayit"
              />
            )}
          </div>
          <div className="card-body">
            <div className="run-config" title="Aktif yapılandırma">
              <span className="run-config-chip">{modelLabel}</span>
              <span className="run-config-chip">{decodeLabel}</span>
            </div>
            <div className="result-label">Dudak Okuma Metni (TR)</div>
            <div className="result-box primary transcript-stream" ref={transcriptRef}>
              {isBusy && (
                <div className="transcript-phase">
                  <div className="loading-dots"><span /><span /><span /></div>
                  <div className="phase-info">
                    <div className="phase-name">{phaseLabel}</div>
                    <div className="phase-bar">
                      <div className="phase-bar-fill" style={{ width: `${Math.max(2, jobProgress)}%` }} />
                    </div>
                  </div>
                </div>
              )}

              {segments.length > 0 ? (
                <div className="transcript-segments">
                  {segments.map((seg, i) => {
                    const isActive = i === activeSegIdx
                    const isPast = videoTime > seg.end
                    const isEmpty = seg.empty || !seg.text
                    return (
                      <button
                        key={i}
                        data-seg={i}
                        type="button"
                        className={`seg-row ${isActive ? 'active' : isPast ? 'past' : 'future'} ${isEmpty ? 'empty' : ''}`}
                        onClick={() => { if (playerRef.current) playerRef.current.currentTime = seg.start }}
                      >
                        <span className="seg-time">{formatDuration(seg.start)} → {formatDuration(seg.end)}</span>
                        {isEmpty ? (
                          <span className="seg-text seg-text-empty">{Icon.alert}{seg.reason || 'Konuşma / dudak algılanmadı'}</span>
                        ) : (
                          <span className="seg-text">{seg.text}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : (
                !isBusy && (
                  <div className="result-status">
                    {jobError ? (
                      <>
                        <div className="result-status-icon">{Icon.alert}</div>
                        <div className="result-status-title">İşlem başarısız</div>
                        <div className="result-status-msg">{jobError}</div>
                      </>
                    ) : runState === 'done' ? (
                      <>
                        <div className="result-status-icon">{Icon.alert}</div>
                        <div className="result-status-title">Konuşma veya dudak tespit edilmedi</div>
                        <div className="result-status-msg">
                          Kayıtta yeterli konuşma sinyali veya yüz/dudak hareketi bulunamadı.
                          İyi ışıkta, net konuşarak ve arka plan sesi olmadan tekrar deneyin.
                        </div>
                      </>
                    ) : (
                      <span className="result-empty">Kayıt başlatın — bitince dudak okuma çıktısı burada görünecek.</span>
                    )}
                  </div>
                )
              )}
            </div>
          </div>
        </section>
      </div>
    </div>
  )
}
