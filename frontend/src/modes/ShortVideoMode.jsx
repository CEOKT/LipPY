import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { Icon } from '../lib/icons.jsx'
import { formatBytes, formatDuration } from '../lib/formatters.js'
import { startLongJob, streamJob } from '../lib/api.js'
import { VideoDropzone } from '../components/VideoDropzone.jsx'
import { ExportButtons } from '../components/ExportButtons.jsx'

/**
 * Mode A — Video Yükle (VAD-chunked streaming response).
 *
 * Backend /api/infer_long: ses tabanlı (VAD) chunk segmentasyon → her chunk için
 * {start, end, text}. SSE ile akış. Frontend chunk'ları senkronize gösterir.
 *
 * Props:
 *   models: [{id, name, available}]
 *   setToast(toast)
 */
export function ShortVideoMode({ models, setToast }) {
  const [file, setFile] = useState(null)
  const [videoUrl, setVideoUrl] = useState(null)
  const [videoMeta, setVideoMeta] = useState(null)
  // useAudio = true → av-fusion (dudak + ses, %24.7 PER — daha iyi)
  // useAudio = false → video (sadece dudak, %48 PER)
  const [useAudio, setUseAudio] = useState(true)
  // decode tier yalnızca "Hızlı" (greedy) / "Bağlamlı" (beam_lm) tercihini tutar
  // Şu an backend uzun-video pipeline'ı bunu kullanıcı bazında değil sabit kullanır
  // (model id'ye göre); buton sadece UI tercihi olarak gösterilir.
  const [decodeMode, setDecodeMode] = useState('beam_lm')
  const [loading, setLoading] = useState(false)
  const [jobPhase, setJobPhase] = useState(null)
  const [jobProgress, setJobProgress] = useState(0)
  const [segments, setSegments] = useState([])
  const [jobError, setJobError] = useState(null)
  const [videoTime, setVideoTime] = useState(0)
  // runState: 'idle' (kontroller açık) | 'running' (işlem sürüyor) | 'done' (bitti / iptal edildi)
  const [runState, setRunState] = useState('idle')

  const videoRef = useRef(null)
  const closeStreamRef = useRef(null)
  const transcriptRef = useRef(null)

  // Ses açık → av-fusion, kapalı → video
  const model = useAudio ? 'av-fusion' : 'video'

  // Video oynatma zamanını izle (transkript senkronu için)
  useEffect(() => {
    const v = videoRef.current
    if (!v) return
    const onTime = () => setVideoTime(v.currentTime || 0)
    const onSeek = () => setVideoTime(v.currentTime || 0)
    v.addEventListener('timeupdate', onTime)
    v.addEventListener('seeking', onSeek)
    return () => {
      v.removeEventListener('timeupdate', onTime)
      v.removeEventListener('seeking', onSeek)
    }
  }, [videoUrl])

  // Video meta toplama
  useEffect(() => {
    if (!videoUrl || !videoRef.current) {
      setVideoMeta(null)
      return
    }
    const el = videoRef.current
    const onMeta = () => {
      setVideoMeta({
        duration: el.duration,
        width: el.videoWidth,
        height: el.videoHeight,
      })
    }
    el.addEventListener('loadedmetadata', onMeta)
    return () => el.removeEventListener('loadedmetadata', onMeta)
  }, [videoUrl])

  const handleFile = useCallback((f) => {
    closeStreamRef.current?.()
    if (videoUrl) URL.revokeObjectURL(videoUrl)
    setFile(f)
    setVideoUrl(URL.createObjectURL(f))
    setSegments([])
    setJobError(null)
    setJobPhase(null)
    setJobProgress(0)
    setRunState('idle')
  }, [videoUrl])

  const clearVideo = () => {
    closeStreamRef.current?.()
    if (videoUrl) URL.revokeObjectURL(videoUrl)
    setFile(null)
    setVideoUrl(null)
    setVideoMeta(null)
    setSegments([])
    setJobError(null)
    setRunState('idle')
  }

  // "Yeni Dosya Seç" — kontrol bar'a geri dön, mevcut sonuçları temizle.
  // Kullanıcı yeni bir dosya seçebilsin diye dropzone'u tekrar aktif et.
  const resetForNew = () => {
    closeStreamRef.current?.()
    if (videoUrl) URL.revokeObjectURL(videoUrl)
    setFile(null)
    setVideoUrl(null)
    setVideoMeta(null)
    setSegments([])
    setJobError(null)
    setJobPhase(null)
    setJobProgress(0)
    setRunState('idle')
  }

  const handleInfer = async () => {
    if (!file) {
      setToast({ type: 'error', message: 'Önce bir video yükleyin' })
      return
    }
    setLoading(true)
    setRunState('running')
    setJobPhase('upload')
    setJobProgress(0)
    setSegments([])
    setJobError(null)
    try {
      const { job_id } = await startLongJob({ file, model, decodeMode })
      const close = streamJob(
        job_id,
        (ev) => {
          if (ev.phase) setJobPhase(ev.phase)
          if (typeof ev.progress === 'number') setJobProgress(ev.progress)
          if (ev.partial_segments?.length) {
            setSegments((s) => [...s, ...ev.partial_segments])
          }
          if (ev.status === 'done') {
            if (Array.isArray(ev.transcript) && ev.transcript.length) {
              setSegments(ev.transcript)
            }
            setLoading(false)
            setJobPhase('done')
            setRunState('done')
          }
          if (ev.status === 'error') {
            setJobError(ev.error || 'Bilinmeyen hata')
            setLoading(false)
            setRunState('done')
            setToast({ type: 'error', message: ev.error || 'Tahmin başarısız' })
          }
          if (ev.status === 'canceled') {
            setLoading(false)
            setRunState('done')
          }
        },
        (err) => {
          console.error('SSE err', err)
        },
      )
      closeStreamRef.current = close
    } catch (e) {
      setLoading(false)
      setRunState('done')
      setJobError(e.message || 'Backend erişilemez')
      setToast({
        type: 'error',
        message: e.message || 'Backend erişilemez. Backend çalışıyor mu?',
      })
    }
  }

  const cancelInfer = () => {
    closeStreamRef.current?.()
    setLoading(false)
    setJobPhase(null)
    setRunState('done')
  }

  // Hızlı = greedy, Bağlamlı = beam_lm (artık backend'e geçiyor)
  const fastDecode = 'greedy'
  const fullDecode = 'beam_lm'
  const modelTier = decodeMode === fastDecode ? 'fast' : 'full'
  const setModelTier = (tier) => {
    setDecodeMode(tier === 'fast' ? fastDecode : fullDecode)
  }

  // Aktif konfigürasyon — ne çalışıyor / ne tetiklendi
  const modelLabel = useAudio ? 'AV-Fusion · ses + dudak' : 'Video · sadece dudak'
  const decodeLabel = modelTier === 'fast' ? 'Hızlı (greedy)' : 'Bağlamlı (KenLM)'

  // Aktif segment: video oynatma zamanına denk gelen chunk
  const activeSegIdx = (() => {
    if (segments.length === 0) return -1
    const t = videoTime
    const idx = segments.findIndex((s) => t >= s.start && t <= s.end)
    if (idx >= 0) return idx
    // Aralarda kalırsa: en yakın bitmiş segment
    const before = segments.findIndex((s) => s.start > t)
    return before > 0 ? before - 1 : segments.length - 1
  })()

  // Aktif segmenti listede otomatik scroll
  useEffect(() => {
    if (activeSegIdx < 0) return
    const el = transcriptRef.current?.querySelector(`[data-seg="${activeSegIdx}"]`)
    el?.scrollIntoView({ block: 'center', behavior: 'smooth' })
  }, [activeSegIdx])

  // Yüz / ROI hatası (job error metni)
  const noLipsDetected = jobError && /yüz|ROI|face|landmark|dudak/i.test(jobError)

  // Faz etiketleri
  const phaseLabel = (() => {
    if (jobPhase === 'upload') return 'Video sunucuya yükleniyor…'
    if (jobPhase === 'tracking') return 'Ses analizi ve segment çıkarımı…'
    if (jobPhase === 'inference') return `Chunk işleniyor (${segments.length} segment)…`
    return 'İşleniyor…'
  })()

  // Video aspect oranı — dropzone'a uygulanır
  const videoAspect = (() => {
    if (!videoMeta?.width || !videoMeta?.height) return null
    return videoMeta.width / videoMeta.height
  })()

  return (
    <div className="mode-grid">
      <div className="left-stack">
        <div className="video-wrap">
          <VideoDropzone
            file={file}
            videoUrl={videoUrl}
            videoMeta={videoMeta}
            videoRef={videoRef}
            onFile={handleFile}
            onClear={clearVideo}
            maxSizeMB={500}
            placeholder="Video yükle veya buraya sürükle"
            hint="MP4, WebM (ses tabanlı segment ayrışımı, max 500 MB)"
            aspectRatio={videoAspect}
          />
        </div>

        {/* Seçenekler — yalnızca idle (BAŞLA öncesi). Video küçülür, ayar yapılır. */}
        {runState === 'idle' && (
          <section className="options-row" aria-label="Tahmin seçenekleri">
            <div className="control-group">
              <span className="control-label">Ses Kullanımı</span>
              <label className={`switch ${useAudio ? 'on' : 'off'}`}>
                <input
                  type="checkbox"
                  checked={useAudio}
                  onChange={(e) => setUseAudio(e.target.checked)}
                />
                <span className="switch-track">
                  <span className="switch-thumb" />
                </span>
              </label>
            </div>

            <div className="control-group">
              <span className="control-label">Model Tipi</span>
              <div className="segmented" role="tablist" aria-label="Model tipi">
                <button
                  type="button"
                  role="tab"
                  aria-selected={modelTier === 'fast'}
                  className={`segmented-option ${modelTier === 'fast' ? 'active' : ''}`}
                  onClick={() => setModelTier('fast')}
                >
                  Hızlı
                </button>
                <button
                  type="button"
                  role="tab"
                  aria-selected={modelTier === 'full'}
                  className={`segmented-option ${modelTier === 'full' ? 'active' : ''}`}
                  onClick={() => setModelTier('full')}
                >
                  Bağlamlı
                </button>
              </div>
            </div>
          </section>
        )}

        <section className="bottom-strip" aria-label="Video bilgisi ve eylem">
          <div className="bottom-info">
            {file ? (
              <>
                <span className="bottom-info-name" title={file.name}>{file.name}</span>
                <span className="bottom-info-dot">·</span>
                <span className="bottom-info-meta">{formatBytes(file.size)}</span>
                {videoMeta && (
                  <>
                    <span className="bottom-info-dot">·</span>
                    <span className="bottom-info-meta">
                      {videoMeta.duration?.toFixed(1)}s
                    </span>
                    <span className="bottom-info-dot">·</span>
                    <span className="bottom-info-meta">
                      {videoMeta.width}×{videoMeta.height}
                    </span>
                  </>
                )}
              </>
            ) : (
              <span className="bottom-info-meta">Henüz video seçilmedi</span>
            )}
          </div>

          <div className="bottom-action">
            {runState === 'idle' && (
              <button
                type="button"
                className="btn-pill-start"
                onClick={handleInfer}
                disabled={!file}
              >
                {Icon.play}
                <span>BAŞLA</span>
              </button>
            )}
            {runState === 'running' && (
              <button
                type="button"
                className="btn-pill-start danger"
                onClick={cancelInfer}
              >
                {Icon.stop}
                <span>İPTAL</span>
              </button>
            )}
            {runState === 'done' && (
              <button
                type="button"
                className="btn-pill-start"
                onClick={resetForNew}
              >
                {Icon.upload}
                <span>YENİ VİDEO</span>
              </button>
            )}
          </div>
        </section>
      </div>

      <div className="right-panel">
        <section className="card transcript-card">
          <div className="card-header transcript-header">
            <h2 className="card-title">Derin Analiz ve Transkript</h2>
            {segments.some((s) => !s.empty && s.text) && !loading && (
              <ExportButtons
                segments={segments}
                baseName={file?.name?.replace(/\.[^.]+$/, '') || 'transkript'}
              />
            )}
          </div>
          <div className="card-body">
            <div className="run-config" title="Aktif yapılandırma">
              <span className="run-config-chip">{modelLabel}</span>
              <span className="run-config-chip">{decodeLabel}</span>
            </div>
            <div className="result-label">
              Dudak Okuma Metni (TR)
              {segments.length > 0 && (
                <span className="seg-count">
                  · {segments.length} segment
                </span>
              )}
            </div>
            <div className="result-box primary transcript-stream" ref={transcriptRef}>
              {/* Faz banner: işlem devam ederken her zaman görünür */}
              {loading && (
                <div className="transcript-phase">
                  <div className="loading-dots"><span /><span /><span /></div>
                  <div className="phase-info">
                    <div className="phase-name">{phaseLabel}</div>
                    <div className="phase-bar">
                      <div
                        className="phase-bar-fill"
                        style={{ width: `${Math.max(2, jobProgress)}%` }}
                      />
                    </div>
                  </div>
                </div>
              )}

              {/* Akan / tamamlanmış segmentler */}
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
                        className={`seg-row ${isActive ? 'active' : isPast ? 'past' : 'future'} ${
                          isEmpty ? 'empty' : ''
                        }`}
                        onClick={() => {
                          if (videoRef.current) videoRef.current.currentTime = seg.start
                        }}
                      >
                        <span className="seg-time">
                          {formatDuration(seg.start)} → {formatDuration(seg.end)}
                        </span>
                        {isEmpty ? (
                          <span className="seg-text seg-text-empty">
                            {Icon.alert}
                            {seg.reason || 'Konuşma / dudak algılanmadı'}
                          </span>
                        ) : (
                          <span className="seg-text">{seg.text}</span>
                        )}
                      </button>
                    )
                  })}
                </div>
              ) : (
                !loading && (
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
                        <div className="result-status-title">
                          Konuşma veya dudak tespit edilmedi
                        </div>
                        <div className="result-status-msg">
                          Videoda yeterli konuşma sinyali veya yüz/dudak hareketi
                          bulunamadığı için transkript çıkarılamadı. Daha net
                          ağız hareketi içeren bir klip deneyin.
                        </div>
                      </>
                    ) : (
                      <span className="result-empty">
                        Video yükleyip BAŞLA tuşuna basın.
                      </span>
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
