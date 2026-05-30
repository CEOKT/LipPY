"""
Ortak CTC decode yardımcıları — inference.py (video) ve av_fusion.py paylaşır.
"""
from __future__ import annotations

import hashlib
import os
import shutil
import tempfile
from pathlib import Path
from typing import Optional

import torch

from backend.vocab import BLANK_IDX


def ascii_safe_path(path: Optional[str]) -> Optional[str]:
    """KenLM C++ katmanı ASCII-olmayan (ör. 'Masaüstü') yolları açamaz.

    Yol ASCII ise olduğu gibi döner. Değilse dosyayı TEMP altında ASCII bir
    isimle (içerik hash'i + boyut) cache'leyip o yolu döndürür. Böylece kenlm
    Türkçe karakterli proje yollarında da çalışır.
    """
    if not path:
        return path
    try:
        path.encode("ascii")
        return path  # zaten ASCII — dokunma
    except UnicodeEncodeError:
        pass

    src = Path(path)
    if not src.is_file():
        return path  # var olmayan dosya; çağıran zaten hata verecek

    # Stabil ASCII isim: orijinal yolun hash'i + uzantı
    digest = hashlib.md5(str(src).encode("utf-8")).hexdigest()[:12]
    dst = Path(tempfile.gettempdir()) / f"lippy_{digest}{src.suffix}"
    try:
        if not dst.is_file() or dst.stat().st_size != src.stat().st_size:
            shutil.copy2(src, dst)
    except OSError as e:
        print(f"[ascii_safe_path] kopyalama hatası: {e}")
        return path
    return str(dst)


def greedy_ctc_decode(log_probs: torch.Tensor) -> list[int]:
    """CTC greedy decode. log_probs: (T, V) → fonem id listesi.

    Ardışık tekrarları ve BLANK'ı atar (standart CTC collapse).
    """
    ids = log_probs.argmax(dim=-1).tolist()
    decoded: list[int] = []
    prev = -1
    for i in ids:
        if i != prev and i != BLANK_IDX:
            decoded.append(i)
        prev = i
    return decoded
