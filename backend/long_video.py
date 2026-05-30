"""
Uzun video → VAD segmentasyon → segment inference → altyazı segmentleri.

Akış:
  1. POST /api/infer_long → video kaydet, job baslat (asyncio task)
  2. ffmpeg ile audio cikar (16kHz mono wav)
  3. silero-VAD → konusma segmentleri [(start, end)] (max 10sn, otomatik bolunur)
  4. Her segment: ffmpeg ile kes → infer (av-fusion-v1cc beam_lm) → {start, end, text}
  5. SSE ile faz/progress + partial_segments akit
  6. Done → transcript

Job store in-memory (dict). Frontend SSE event formati:
  {status, phase, progress}                       — faz + yuzde
  {partial_segments: [{start, end, text}]}        — akista eklenir
  {status:'done', transcript:[...]}               — final
"""
from __future__ import annotations

import asyncio
import json
import os
import subprocess
import tempfile
import time
import uuid
from typing import Optional

SAMPLE_RATE = 16000
SEG_MAX_SEC = 10.0          # av-fusion egitimi MAX_AUDIO_SEC ile uyumlu
SEG_MIN_SEC = 0.4

# Job store: job_id -> dict(status, phase, progress, queue, transcript, error, video_path, cancel)
_jobs: dict[str, dict] = {}
_vad_model = None


def _load_vad():
    global _vad_model
    if _vad_model is None:
        import os, shutil, torch
        import silero_vad
        original_path = os.path.join(os.path.dirname(silero_vad.__file__), "data", "silero_vad.jit")
        temp_path = os.path.join(os.environ.get("TEMP", "C:\\temp"), "silero_vad.jit")
        if not os.path.exists(temp_path):
            os.makedirs(os.path.dirname(temp_path), exist_ok=True)
            shutil.copy2(original_path, temp_path)
        _vad_model = torch.jit.load(temp_path)
        _vad_model.eval()
    return _vad_model


def _ffmpeg_exe() -> str:
    """av_fusion'daki ffmpeg bulucuyu yeniden kullan (imageio-ffmpeg)."""
    from backend.av_fusion import _get_ffmpeg_exe
    return _get_ffmpeg_exe()


def _extract_audio(video_path: str) -> Optional[str]:
    """Video'dan 16kHz mono wav cikar (VAD icin)."""
    audio_path = video_path + ".vad.wav"
    try:
        r = subprocess.run(
            [_ffmpeg_exe(), "-y", "-i", video_path, "-vn", "-acodec", "pcm_s16le",
             "-ar", str(SAMPLE_RATE), "-ac", "1", audio_path],
            capture_output=True, timeout=300, text=True,
        )
        if os.path.exists(audio_path) and os.path.getsize(audio_path) > 1000:
            return audio_path
        print(f"[long_video] audio cikarilamadi rc={r.returncode}: {(r.stderr or '')[-300:]}")
    except Exception as e:
        print(f"[long_video] audio cikarma hatasi: {e}")
    return None


def _vad_segments(audio_path: str) -> list[tuple[float, float]]:
    """silero-VAD ile konusma segmentleri. max SEG_MAX_SEC (otomatik bolunur)."""
    from silero_vad import get_speech_timestamps
    import soundfile as sf
    import torch
    model = _load_vad()
    wav_np, _ = sf.read(audio_path, dtype='float32')
    wav = torch.from_numpy(wav_np).float()
    ts = get_speech_timestamps(
        wav, model,
        sampling_rate=SAMPLE_RATE,
        return_seconds=True,
        max_speech_duration_s=SEG_MAX_SEC,
        min_speech_duration_ms=300,
        min_silence_duration_ms=200,
    )
    segs = []
    for t in ts:
        s, e = float(t["start"]), float(t["end"])
        if e - s >= SEG_MIN_SEC:
            segs.append((s, e))
    return segs


def _video_duration(video_path: str) -> float:
    """Video suresini (sn) dondur (cv2 ile)."""
    try:
        import cv2
        cap = cv2.VideoCapture(video_path)
        fps = cap.get(cv2.CAP_PROP_FPS) or 25.0
        n = cap.get(cv2.CAP_PROP_FRAME_COUNT) or 0
        cap.release()
        return (n / fps) if fps > 0 else 0.0
    except Exception as e:
        print(f"[long_video] sure okunamadi: {e}")
        return 0.0


def _fixed_window_segments(video_path: str, win: float = SEG_MAX_SEC) -> list[tuple[float, float]]:
    """Sessiz video / VAD bos icin sabit-pencere segmentasyon."""
    dur = _video_duration(video_path)
    if dur <= 0:
        return []
    segs = []
    t = 0.0
    while t < dur:
        segs.append((t, min(t + win, dur)))
        t += win
    return segs


def _cut_segment(video_path: str, start: float, end: float) -> Optional[bytes]:
    """Video+audio segmentini kes (re-encode, keyframe-safe) → bytes."""
    out = f"{video_path}.seg_{int(start*1000)}_{int(end*1000)}.mp4"
    try:
        r = subprocess.run(
            [_ffmpeg_exe(), "-y", "-ss", f"{start:.3f}", "-to", f"{end:.3f}",
             "-i", video_path, "-c:v", "libx264", "-preset", "ultrafast",
             "-c:a", "aac", "-ar", str(SAMPLE_RATE), out],
            capture_output=True, timeout=120, text=True,
        )
        if os.path.exists(out) and os.path.getsize(out) > 1000:
            with open(out, "rb") as f:
                data = f.read()
            return data
        print(f"[long_video] segment kesilemedi ({start:.1f}-{end:.1f}) rc={r.returncode}")
    except Exception as e:
        print(f"[long_video] segment kesme hatasi: {e}")
    finally:
        try:
            os.unlink(out)
        except OSError:
            pass
    return None


def _infer_segment_detailed(
    seg_bytes: bytes, model_id: str, decode_mode: str = "beam_lm"
) -> tuple[str, Optional[str], dict]:
    """Segment bytes → (text, reason, info).

    text='' + reason set → bu segment için metin çıkmadı (boş gösterilecek).
    reason None → text geçerli.
    info: {'audio_mode': ..., 'frames': ...} (tanı/log için)

    reason değerleri (kullanıcıya gösterilir):
      'Dudak algılanmadı'      — ROI/yüz bulunamadı
      'Anlaşılır konuşma yok'  — model boş/(boş) döndü
      'Net konuşma yok'        — halüsinasyon filtresine takıldı
      'Çözümlenemedi' / 'Hata' — beklenmeyen durum
    """
    info: dict = {}
    try:
        if model_id == "av-fusion":
            from backend.av_fusion import infer_av_fusion
            ok, text, details = infer_av_fusion(seg_bytes, None, decode_mode=decode_mode)
        else:  # "video" (video-only)
            from backend.inference import infer_from_video_bytes
            ok, text, details = infer_from_video_bytes(seg_bytes, model_id=model_id, decode_mode=decode_mode)

        info = {
            "audio_mode": details.get("audio_mode", "normal"),
            "frames": details.get("frames"),
        }
        print(f"[seg] ok={ok}, text='{text}', audio_mode={info['audio_mode']}, "
              f"frames={info['frames']}, decode={decode_mode}, err={details.get('error')}",
              flush=True)

        if not ok:
            err = (details.get("error") or "").lower()
            if any(k in err for k in ("yüz", "yuz", "face", "roi", "landmark", "dudak")):
                return "", "Dudak algılanmadı", info
            return "", "Çözümlenemedi", info

        text = (text or "").strip()
        if not text or text == "(boş)":
            return "", "Anlaşılır konuşma yok", info

        # Halüsinasyon kontrolü: çoğunlukla sesli harften oluşan çöp çıktı
        vowels = "aeıioöuü"
        consonant_count = sum(1 for c in text.lower() if c.isalpha() and c not in vowels)
        if len(text) > 3 and consonant_count < len(text) * 0.15:
            print(f"[seg] Halüsinasyon tespit edildi: '{text}'", flush=True)
            return "", "Net konuşma yok", info

        return text, None, info

    except Exception as e:
        print(f"[seg] inference hatasi: {e}", flush=True)
        return "", "Hata", info


def _infer_segment(seg_bytes: bytes, model_id: str, decode_mode: str = "beam_lm") -> Optional[str]:
    """Geriye-uyumlu sarmalayıcı: metin ya da None."""
    text, _, _ = _infer_segment_detailed(seg_bytes, model_id, decode_mode)
    return text or None


async def _emit(job: dict, event: dict):
    """SSE queue'ya event koy."""
    await job["queue"].put(event)


async def process_long_video(job_id: str, video_path: str, model_id: str, decode_mode: str = "beam_lm"):
    """Ana isleme task'i (asyncio). Blocking islemler to_thread ile."""
    job = _jobs[job_id]
    try:
        # Faz 1: audio cikar (tracking fazi altinda)
        job["status"] = "processing"
        job["phase"] = "tracking"
        job["progress"] = 0
        await _emit(job, {"status": "processing", "phase": "tracking", "progress": 5})

        audio_path = await asyncio.to_thread(_extract_audio, video_path)

        # Faz 2: segmentasyon — ses varsa VAD, yoksa sabit-pencere (sessiz video)
        await _emit(job, {"status": "processing", "phase": "tracking", "progress": 40})
        segments = []
        if audio_path:
            segments = await asyncio.to_thread(_vad_segments, audio_path)
            try:
                os.unlink(audio_path)
            except OSError:
                pass

        silent = False
        if not segments:
            # Sessiz video VEYA VAD konusma bulamadi -> sabit-pencere fallback (video-only)
            silent = True
            segments = await asyncio.to_thread(_fixed_window_segments, video_path)
            await _emit(job, {"status": "processing", "phase": "tracking", "progress": 80,
                              "note": "ses yok/az -> sabit pencere segmentasyon (video-only kalite)"})

        if not segments:
            job["status"] = "done"
            job["transcript"] = []
            await _emit(job, {"status": "done", "transcript": [], "phase": "inference", "progress": 100})
            return

        await _emit(job, {"status": "processing", "phase": "tracking", "progress": 100})

        # Faz 3: segment segment inference
        job["phase"] = "inference"
        transcript = []
        n = len(segments)
        for i, (start, end) in enumerate(segments):
            if job.get("cancel"):
                job["status"] = "canceled"
                await _emit(job, {"status": "canceled"})
                return

            seg_bytes = await asyncio.to_thread(_cut_segment, video_path, start, end)
            text, reason = "", "Çözümlenemedi"
            if seg_bytes:
                text, reason, _info = await asyncio.to_thread(
                    _infer_segment_detailed, seg_bytes, model_id, decode_mode
                )

            progress = (i + 1) / n * 100
            # Zaman atlaması olmasın: HER segment emit edilir. Metin yoksa
            # 'empty' + 'reason' ile placeholder gösterilir (video ile senkron kalır).
            seg = {"start": round(start, 2), "end": round(end, 2), "text": text}
            if not text:
                seg["empty"] = True
                seg["reason"] = reason
            transcript.append(seg)
            await _emit(job, {"status": "processing", "phase": "inference",
                              "progress": progress, "partial_segments": [seg]})

        # Done
        job["status"] = "done"
        job["transcript"] = transcript
        await _emit(job, {"status": "done", "phase": "inference", "progress": 100,
                          "transcript": transcript})

    except Exception as e:
        job["status"] = "error"
        job["error"] = str(e)
        await _emit(job, {"status": "error", "error": str(e)})
        print(f"[long_video] job {job_id} hata: {e}")
    # NOT: kaynak video SİLİNMEZ — replay için MP4'e çevrilecek (clip endpoint).
    # Eski job dosyaları create_job içinde TTL ile temizlenir.


def _cleanup_old_jobs(ttl_sec: int = 1800) -> None:
    """Eski job'ların disk dosyalarını (kaynak + mp4) temizle."""
    now = time.time()
    for jid, job in list(_jobs.items()):
        if now - job.get("created", now) > ttl_sec:
            for key in ("video_path", "clip_path"):
                p = job.get(key)
                if p and os.path.exists(p):
                    try:
                        os.unlink(p)
                    except OSError:
                        pass
            _jobs.pop(jid, None)


def _probe_streams(path: str) -> str:
    """Dosyadaki stream'leri ffprobe-style döndür (tanı için)."""
    try:
        r = subprocess.run(
            [_ffmpeg_exe(), "-i", path],
            capture_output=True, timeout=10, text=True,
        )
        lines = [l.strip() for l in (r.stderr or "").splitlines()
                 if "Stream" in l or "Duration" in l]
        return " | ".join(lines)
    except Exception as e:
        return f"probe-err: {e}"


def _convert_to_mp4(src_path: str) -> Optional[str]:
    """Kayıt (webm) → temiz oynatılabilir MP4 (h264 + aac, faststart).

    Tarayıcı MediaRecorder WebM'ini blob olarak oynatırken sesi çalmıyor;
    MP4 bu sorunu çözer (ses + doğru süre).
    """
    out = src_path + ".play.mp4"
    if os.path.exists(out) and os.path.getsize(out) > 1000:
        print(f"[clip mp4] cache hit: {out}", flush=True)
        print(f"[clip mp4] MP4 streams: {_probe_streams(out)}", flush=True)
        return out

    # Önce KAYNAK dosyada ses var mı (asıl tanı bu!)
    print(f"[clip mp4] kaynak (webm) streams: {_probe_streams(src_path)}", flush=True)

    try:
        r = subprocess.run(
            [_ffmpeg_exe(), "-y", "-i", src_path,
             "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
             "-c:a", "aac", "-b:a", "128k", "-ac", "2",
             "-movflags", "+faststart", out],
            capture_output=True, timeout=120, text=True,
        )
        if os.path.exists(out) and os.path.getsize(out) > 1000:
            print(f"[clip mp4] dönüşüm OK: {out}", flush=True)
            print(f"[clip mp4] MP4 streams: {_probe_streams(out)}", flush=True)
            return out
        print(f"[clip mp4] dönüşüm hatası rc={r.returncode}: {(r.stderr or '')[-500:]}", flush=True)
    except Exception as e:
        print(f"[clip mp4] hata: {e}", flush=True)
    return None


def get_clip_path(job_id: str) -> Optional[str]:
    """Job'ın replay MP4 yolunu döndür (yoksa lazily çevir + cache'le)."""
    job = _jobs.get(job_id)
    if not job:
        return None
    cached = job.get("clip_path")
    if cached and os.path.exists(cached):
        return cached
    src = job.get("video_path")
    if not src or not os.path.exists(src):
        return None
    mp4 = _convert_to_mp4(src)
    if mp4:
        job["clip_path"] = mp4
    return mp4


def create_job(video_bytes: bytes, model_id: str, decode_mode: str = "beam_lm") -> str:
    """Video'yu kaydet, job olustur, isleme task'ini baslat. job_id doner."""
    _cleanup_old_jobs()
    job_id = str(uuid.uuid4())
    tmp = tempfile.NamedTemporaryFile(suffix=".mp4", delete=False)
    tmp.write(video_bytes)
    tmp.flush()
    tmp.close()
    _jobs[job_id] = {
        "status": "queued",
        "phase": "upload",
        "progress": 0,
        "queue": asyncio.Queue(),
        "transcript": None,
        "error": None,
        "cancel": False,
        "video_path": tmp.name,
        "model_id": model_id,
        "decode_mode": decode_mode,
        "created": time.time(),
    }
    asyncio.create_task(process_long_video(job_id, tmp.name, model_id, decode_mode))
    return job_id


def get_job_status(job_id: str) -> Optional[dict]:
    job = _jobs.get(job_id)
    if not job:
        return None
    return {
        "job_id": job_id,
        "status": job["status"],
        "phase": job["phase"],
        "progress": job["progress"],
        "error": job["error"],
        "n_segments": len(job["transcript"]) if job["transcript"] else 0,
    }


def cancel_job(job_id: str) -> bool:
    job = _jobs.get(job_id)
    if job:
        job["cancel"] = True
        return True
    return False


async def stream_events(job_id: str):
    """SSE generator. Queue'dan event'leri yield et (data: JSON\\n\\n)."""
    job = _jobs.get(job_id)
    if not job:
        yield f"data: {json.dumps({'status': 'error', 'error': 'job bulunamadi'})}\n\n"
        return
    q = job["queue"]
    # Baslangic durumu
    initial_event = {'status': job['status'], 'phase': job['phase'], 'progress': job['progress']}
    if job['status'] == 'done' and job.get('transcript') is not None:
        initial_event['transcript'] = job['transcript']
    yield f"data: {json.dumps(initial_event, ensure_ascii=False)}\n\n"
    while True:
        try:
            ev = await asyncio.wait_for(q.get(), timeout=300)
        except asyncio.TimeoutError:
            yield ": keepalive\n\n"
            continue
        yield f"data: {json.dumps(ev, ensure_ascii=False)}\n\n"
        if ev.get("status") in ("done", "error", "canceled"):
            break
