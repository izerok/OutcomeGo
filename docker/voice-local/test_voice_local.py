"""Unit and HTTP integration tests for OutcomeGo's voice-local service.

Covers Spec 002.2 V7 & V8 without downloading any model weights over the network.
Run with:
    python3 -m unittest discover -s docker/voice-local -p 'test_*.py' -v
"""

from __future__ import annotations

import hashlib
import http.client
import io
import json
import logging
import os
import shutil
import struct
import tarfile
import tempfile
import threading
import time
import unittest
from collections import namedtuple
from collections.abc import Callable, Iterator
from pathlib import Path
from typing import Any, Literal

try:
    from .catalog import (
        CATALOG_VERSION,
        DEFAULT_CATALOG,
        CatalogModel,
        ModelCatalog,
        VoiceDefinition,
    )
    from .manager import (
        DownloadCancelledError,
        DownloadStallError,
        ModelDownloader,
        ModelManager,
        OFFLINE_MANIFEST_FILENAME,
    )
    from .runtime import (
        ModelRuntimeBackend,
        VoiceRuntimeError,
        parse_wav_pcm16_mono,
        resample_float_to_pcm16_24k,
        wrap_pcm16_as_wav,
    )
    from .server import VoiceLocalHTTPServer
except ImportError:
    from catalog import (
        CATALOG_VERSION,
        DEFAULT_CATALOG,
        CatalogModel,
        ModelCatalog,
        VoiceDefinition,
    )
    from manager import (
        DownloadCancelledError,
        DownloadStallError,
        ModelDownloader,
        ModelManager,
        OFFLINE_MANIFEST_FILENAME,
    )
    from runtime import (
        ModelRuntimeBackend,
        VoiceRuntimeError,
        parse_wav_pcm16_mono,
        resample_float_to_pcm16_24k,
        wrap_pcm16_as_wav,
    )
    from server import VoiceLocalHTTPServer


DiskUsage = namedtuple("DiskUsage", ["total", "used", "free"])


def make_pcm16_wav(
    num_samples: int = 320,
    sample_rate: int = 16000,
    channels: int = 1,
    amplitude: int = 1000,
    extra_chunk: bool = False,
) -> bytes:
    """Create a valid PCM16 WAV byte payload for tests."""
    pcm = struct.pack(f"<{num_samples * channels}h", *([amplitude] * (num_samples * channels)))
    if not extra_chunk:
        return wrap_pcm16_as_wav(pcm, sample_rate=sample_rate, channels=channels)

    # Insert a non-standard LIST chunk between fmt and data to verify chunk walking.
    bits_per_sample = 16
    byte_rate = sample_rate * channels * 2
    block_align = channels * 2
    fmt_chunk = struct.pack(
        "<4sIHHIIHH",
        b"fmt ",
        16,
        1,
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
    )
    list_payload = b"INFOabc"  # Odd length (7 bytes) to test RIFF word padding
    list_chunk = struct.pack("<4sI", b"LIST", len(list_payload)) + list_payload + b"\x00"
    data_chunk = struct.pack("<4sI", b"data", len(pcm)) + pcm
    riff_body = b"WAVE" + fmt_chunk + list_chunk + data_chunk
    return struct.pack("<4sI", b"RIFF", len(riff_body)) + riff_body


def make_tar_bz2(files: dict[str, bytes]) -> bytes:
    """Build an in-memory `.tar.bz2` archive from `{arcname: content}`."""
    buf = io.BytesIO()
    with tarfile.open(fileobj=buf, mode="w:bz2") as tf:
        for arcname, content in files.items():
            info = tarfile.TarInfo(name=arcname)
            info.size = len(content)
            tf.addfile(info, io.BytesIO(content))
    return buf.getvalue()


def sha256_bytes(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def encode_multipart(
    fields: dict[str, str],
    files: dict[str, tuple[str, bytes, str]],
    boundary: str = "----OutcomeGoTestBoundary7MA4YWxkTrZu0gW",
) -> tuple[str, bytes]:
    """Build a standard `multipart/form-data` request body."""
    parts: list[bytes] = []
    for name, value in fields.items():
        parts.append(
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"\r\n\r\n'
            f"{value}\r\n".encode("utf-8")
        )
    for name, (filename, content, content_type) in files.items():
        header = (
            f"--{boundary}\r\n"
            f'Content-Disposition: form-data; name="{name}"; filename="{filename}"\r\n'
            f"Content-Type: {content_type}\r\n\r\n"
        ).encode("utf-8")
        parts.append(header + content + b"\r\n")
    parts.append(f"--{boundary}--\r\n".encode("utf-8"))
    return f"multipart/form-data; boundary={boundary}", b"".join(parts)


class FakeDownloader(ModelDownloader):
    """Deterministic downloader supporting progress hooks, stalls, and cancellation."""

    def __init__(
        self,
        payloads: dict[str, bytes],
        *,
        chunk_size: int = 16,
        on_chunk: Callable[[str, int, threading.Event], None] | None = None,
        stall_urls: set[str] | None = None,
    ) -> None:
        self.payloads = dict(payloads)
        self.chunk_size = max(1, chunk_size)
        self.on_chunk = on_chunk
        self.stall_urls = set(stall_urls or ())
        self.download_calls: list[str] = []
        self._lock = threading.Lock()

    def download(
        self,
        url: str,
        dest_path: Path,
        cancel_event: threading.Event,
        stall_timeout_s: float,
        on_progress: Callable[[int], None],
    ) -> int:
        with self._lock:
            self.download_calls.append(url)

        if url in self.stall_urls:
            # Wait up to stall_timeout_s without delivering bytes, honoring cancel.
            deadline = time.monotonic() + stall_timeout_s
            while time.monotonic() < deadline:
                if cancel_event.is_set():
                    raise DownloadCancelledError("cancelled while stalled")
                time.sleep(min(0.01, max(0.001, deadline - time.monotonic())))
            raise DownloadStallError(f"stalled after {stall_timeout_s}s")

        if url not in self.payloads:
            raise RuntimeError(f"HTTP 404 for {url}")

        data = self.payloads[url]
        total = 0
        with dest_path.open("wb") as out:
            for offset in range(0, len(data), self.chunk_size):
                if cancel_event.is_set():
                    raise DownloadCancelledError("cancelled")
                chunk = data[offset : offset + self.chunk_size]
                out.write(chunk)
                total += len(chunk)
                on_progress(total)
                if self.on_chunk is not None:
                    self.on_chunk(url, total, cancel_event)
        if cancel_event.is_set():
            raise DownloadCancelledError("cancelled")
        return total


class FakeRuntimeBackend(ModelRuntimeBackend):
    """Deterministic inference engine for lifecycle, OOM, and concurrency tests."""

    def __init__(
        self,
        *,
        max_loaded_models: int | None = None,
        load_delay_s: float = 0.0,
        infer_hook: Callable[[str], None] | None = None,
    ) -> None:
        self.max_loaded_models = max_loaded_models
        self.load_delay_s = load_delay_s
        self.infer_hook = infer_hook
        self.loaded: dict[str, Path] = {}
        self.load_counts: dict[str, int] = {}
        self.unload_counts: dict[str, int] = {}
        self._lock = threading.Lock()

    def load_model(self, entry: CatalogModel, model_dir: Path) -> Any:
        if self.load_delay_s > 0:
            time.sleep(self.load_delay_s)
        with self._lock:
            if self.max_loaded_models is not None and len(self.loaded) >= self.max_loaded_models:
                raise MemoryError("Simulated OOM: memory limit reached")
            marker_file = model_dir / entry.required_files[0]
            marker = marker_file.read_bytes().decode("utf-8", errors="ignore")
            self.loaded[entry.id] = model_dir
            self.load_counts[entry.id] = self.load_counts.get(entry.id, 0) + 1
            return {"model_id": entry.id, "marker": marker, "dir": str(model_dir)}

    def unload_model(self, entry: CatalogModel, handle: Any) -> None:
        del handle
        with self._lock:
            self.loaded.pop(entry.id, None)
            self.unload_counts[entry.id] = self.unload_counts.get(entry.id, 0) + 1

    def transcribe(
        self,
        entry: CatalogModel,
        handle: Any,
        wav_bytes: bytes,
        language: str | None,
    ) -> str:
        samples, sample_rate = parse_wav_pcm16_mono(wav_bytes, 16000)
        if self.infer_hook is not None:
            self.infer_hook(entry.id)
        lang_tag = language or "auto"
        return f"transcript:{entry.id}:{handle['marker']}:{lang_tag}:{len(samples)}@{sample_rate}"

    def synthesize(
        self,
        entry: CatalogModel,
        handle: Any,
        text: str,
        voice: VoiceDefinition,
        response_format: Literal["pcm", "wav"],
    ) -> Iterator[bytes]:
        del handle
        if self.infer_hook is not None:
            self.infer_hook(entry.id)
        # Generate deterministic 20 ms of 24 kHz audio (480 samples) scaled by speaker_id.
        val = max(-0.8, min(0.8, (voice.speaker_id % 10 + 1) * 0.05))
        samples = [val if i % 2 == 0 else -val for i in range(480)]
        pcm = resample_float_to_pcm16_24k(samples, 24000, 24000)
        if response_format == "wav":
            yield wrap_pcm16_as_wav(pcm, sample_rate=24000, channels=1)
            return
        # Yield in two chunks to exercise streaming aggregation.
        mid = len(pcm) // 2
        yield pcm[:mid]
        yield pcm[mid:]


class VirtualClock:
    """Thread-safe monotonic clock for deterministic 299s / 300s idle tests."""

    def __init__(self, start: float = 1000.0) -> None:
        self._now = start
        self._lock = threading.Lock()

    def __call__(self) -> float:
        with self._lock:
            return self._now

    def advance(self, seconds: float) -> float:
        with self._lock:
            self._now += seconds
            return self._now


def build_test_fixtures() -> tuple[ModelCatalog, dict[str, bytes]]:
    """Build a small deterministic catalog with pinned SHA-256 archives & single files."""
    stt_archive = make_tar_bz2(
        {
            "stt-v1/model.int8.onnx": b"stt-v1-weights-data-1234567890",
            "stt-v1/tokens.txt": b"<blank>\nhello\nworld\n",
        }
    )
    tts_archive = make_tar_bz2(
        {
            "tts-v1/model.onnx": b"tts-v1-weights-data-abcdef",
            "tts-v1/voices.bin": b"voices-binary-table-0123456789",
            "tts-v1/tokens.txt": b"a\nb\nc\n",
        }
    )
    vad_bytes = b"silero-vad-v5-onnx-weights-payload"

    stt_model = CatalogModel(
        id="sensevoice-small-int8",
        task="stt",
        runtime_kind="sensevoice",
        name="SenseVoice Small (INT8)",
        version="v1",
        url="https://example.test/stt-v1.tar.bz2",
        archive_format="tar.bz2",
        archive_strip_dir="stt-v1",
        required_files=("model.int8.onnx", "tokens.txt"),
        languages=("zh", "en"),
        license="MIT",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=len(stt_archive),
        sha256=sha256_bytes(stt_archive),
        exact_size=True,
        verified=False,
    )
    tts_model = CatalogModel(
        id="kokoro-multi-lang-v1_1",
        task="tts",
        runtime_kind="kokoro",
        name="Kokoro Multi-Lang v1.1",
        version="v1",
        url="https://example.test/tts-v1.tar.bz2",
        archive_format="tar.bz2",
        archive_strip_dir="tts-v1",
        required_files=("model.onnx", "voices.bin", "tokens.txt"),
        languages=("zh", "en"),
        license="Apache-2.0",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=len(tts_archive),
        sha256=sha256_bytes(tts_archive),
        exact_size=True,
        voices=(
            VoiceDefinition("zf_001", "Chinese Female 001", "zh-CN", "female", 3),
            VoiceDefinition("zm_001", "Chinese Male 001", "zh-CN", "male", 58),
            VoiceDefinition("af_heart", "English Female (Heart)", "en-US", "female", 0),
        ),
        verified=False,
        sample_rate=24000,
    )
    vad_model = CatalogModel(
        id="silero-vad-v5",
        task="vad",
        runtime_kind="silero_vad",
        name="Silero VAD v5",
        version="v5.1.2",
        url="https://example.test/silero_vad.onnx",
        archive_format="none",
        required_files=("silero_vad.onnx",),
        languages=("multi",),
        license="MIT",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=len(vad_bytes),
        sha256=sha256_bytes(vad_bytes),
        exact_size=True,
        verified=False,
    )

    catalog = ModelCatalog(version=CATALOG_VERSION, models=(stt_model, tts_model, vad_model))
    payloads = {
        stt_model.url: stt_archive,
        tts_model.url: tts_archive,
        vad_model.url: vad_bytes,
    }
    return catalog, payloads


class CatalogAndAudioTests(unittest.TestCase):
    def test_default_catalog_entries_and_kokoro_voices(self) -> None:
        self.assertEqual(DEFAULT_CATALOG.version, "2026.12.15-v1")
        ids = [m.id for m in DEFAULT_CATALOG.list_models()]
        self.assertEqual(
            ids,
            [
                "sensevoice-small-int8",
                "whisper-large-v3-turbo-int8",
                "kokoro-multi-lang-v1_1",
                "silero-vad-v5",
            ],
        )
        for model in DEFAULT_CATALOG.list_models():
            self.assertTrue(model.url.startswith("https://"))
            self.assertIn("linux/amd64", model.platforms)
            self.assertIn("linux/arm64", model.platforms)
            self.assertFalse(model.verified)
            self.assertFalse(model.recommended)
            self.assertGreater(model.size_bytes, 0)

        kokoro = DEFAULT_CATALOG.get("kokoro-multi-lang-v1_1")
        assert kokoro is not None
        voice_ids = {v.id for v in kokoro.voices}
        for expected in (
            "zf_001",
            "zf_002",
            "zf_003",
            "zf_004",
            "zm_001",
            "zm_002",
            "zm_003",
            "zm_004",
            "af_heart",
            "af_bella",
            "am_adam",
        ):
            self.assertIn(expected, voice_ids)
            resolved = kokoro.resolve_voice(expected)
            assert resolved is not None
            self.assertGreaterEqual(resolved.speaker_id, 0)
            self.assertLess(resolved.speaker_id, 103)

        self.assertIsNone(kokoro.resolve_voice("nonexistent_voice"))

    def test_wav_parser_handles_extra_chunks_and_stereo_resampling(self) -> None:
        wav_48k_stereo = make_pcm16_wav(
            num_samples=480, sample_rate=48000, channels=2, amplitude=16384, extra_chunk=True
        )
        samples, sr = parse_wav_pcm16_mono(wav_48k_stereo, target_sample_rate=16000)
        self.assertEqual(sr, 16000)
        self.assertEqual(len(samples), 160)
        self.assertAlmostEqual(samples[0], 0.5, places=3)

        with self.assertRaises(VoiceRuntimeError) as ctx:
            parse_wav_pcm16_mono(b"not a wav file at all" * 4)
        self.assertEqual(ctx.exception.code, "voice_format_unsupported")

        # Truncated WAV rejected
        with self.assertRaises(VoiceRuntimeError) as ctx2:
            parse_wav_pcm16_mono(wav_48k_stereo[:-5])
        self.assertEqual(ctx2.exception.code, "voice_format_unsupported")


class ModelManagerV7Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.models_dir = Path(self.tmp_dir.name) / "models"
        self.catalog, self.payloads = build_test_fixtures()

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def test_download_progress_and_atomic_install(self) -> None:
        observed_progress: list[int] = []
        started = threading.Event()
        release = threading.Event()

        def on_chunk(_url: str, total: int, _cancel: threading.Event) -> None:
            observed_progress.append(total)
            if not started.is_set():
                started.set()
                release.wait(timeout=2.0)

        downloader = FakeDownloader(self.payloads, chunk_size=32, on_chunk=on_chunk)
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=downloader,
        )
        try:
            view = mgr.perform_action("sensevoice-small-int8", "download")
            self.assertEqual(view["diskStatus"], "downloading")
            self.assertTrue(started.wait(timeout=2.0))

            mid_view = mgr.get_model_view("sensevoice-small-int8")
            self.assertEqual(mid_view["diskStatus"], "downloading")
            self.assertGreater(mid_view["downloadedBytes"], 0)

            release.set()
            mgr.wait_for_background_tasks("sensevoice-small-int8")

            final_view = mgr.get_model_view("sensevoice-small-int8")
            self.assertEqual(final_view["diskStatus"], "installed")
            self.assertIsNone(final_view["error"])
            self.assertGreater(len(observed_progress), 1)

            current_dir = self.models_dir / "sensevoice-small-int8" / "current"
            self.assertTrue((current_dir / "model.int8.onnx").is_file())
            self.assertTrue((current_dir / "tokens.txt").is_file())
            # Temporary staging directory must be cleaned up.
            tmp_root = self.models_dir / ".tmp"
            self.assertEqual(list(tmp_root.iterdir()) if tmp_root.exists() else [], [])
        finally:
            mgr.shutdown()

    def test_cancel_download_aborts_and_cleans_temp_only(self) -> None:
        # Pre-install VAD model so we can verify cancel leaves other models intact.
        vad_downloader = FakeDownloader(self.payloads)
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=vad_downloader,
        )
        try:
            mgr.perform_action("silero-vad-v5", "download")
            mgr.wait_for_background_tasks("silero-vad-v5")
            self.assertEqual(mgr.get_model_view("silero-vad-v5")["diskStatus"], "installed")

            in_progress = threading.Event()

            def block_until_cancel(_url: str, _total: int, cancel: threading.Event) -> None:
                in_progress.set()
                cancel.wait(timeout=2.0)

            mgr.downloader = FakeDownloader(self.payloads, chunk_size=16, on_chunk=block_until_cancel)
            mgr.perform_action("sensevoice-small-int8", "download")
            self.assertTrue(in_progress.wait(timeout=2.0))

            mgr.perform_action("sensevoice-small-int8", "cancel")
            mgr.wait_for_background_tasks("sensevoice-small-int8")

            stt_view = mgr.get_model_view("sensevoice-small-int8")
            self.assertEqual(stt_view["diskStatus"], "not_installed")
            self.assertEqual(stt_view["downloadedBytes"], 0)
            self.assertIsNone(stt_view["error"])
            self.assertFalse((self.models_dir / "sensevoice-small-int8" / "current").exists())

            # Temp dir cleaned, while previously installed VAD model remains intact.
            tmp_root = self.models_dir / ".tmp"
            self.assertEqual(list(tmp_root.iterdir()) if tmp_root.exists() else [], [])
            self.assertTrue((self.models_dir / "silero-vad-v5" / "current" / "silero_vad.onnx").is_file())
        finally:
            mgr.shutdown()

    def test_hash_mismatch_rejected(self) -> None:
        bad_payloads = dict(self.payloads)
        vad_url = self.catalog.get("silero-vad-v5").url  # type: ignore[union-attr]
        # Same length as expected, but corrupted bytes -> SHA-256 mismatch.
        bad_payloads[vad_url] = b"X" * len(self.payloads[vad_url])

        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=FakeDownloader(bad_payloads),
        )
        try:
            mgr.perform_action("silero-vad-v5", "download")
            mgr.wait_for_background_tasks("silero-vad-v5")

            view = mgr.get_model_view("silero-vad-v5")
            self.assertEqual(view["diskStatus"], "failed")
            self.assertIn("checksum_mismatch", view["error"] or "")
            self.assertFalse((self.models_dir / "silero-vad-v5" / "current").exists())
        finally:
            mgr.shutdown()

    def test_insufficient_disk_space_rejected(self) -> None:
        downloader = FakeDownloader(self.payloads)
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=downloader,
            disk_usage_fn=lambda _p: DiskUsage(total=100, used=95, free=5),
        )
        try:
            view = mgr.perform_action("sensevoice-small-int8", "download")
            self.assertEqual(view["diskStatus"], "failed")
            self.assertIn("insufficient_disk_space", view["error"] or "")
            self.assertEqual(downloader.download_calls, [])
        finally:
            mgr.shutdown()

    def test_stall_timeout_fails_cleanly(self) -> None:
        vad_url = self.catalog.get("silero-vad-v5").url  # type: ignore[union-attr]
        downloader = FakeDownloader(self.payloads, stall_urls={vad_url})
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=downloader,
            stall_timeout_s=0.08,
        )
        try:
            mgr.perform_action("silero-vad-v5", "download")
            mgr.wait_for_background_tasks("silero-vad-v5")

            view = mgr.get_model_view("silero-vad-v5")
            self.assertEqual(view["diskStatus"], "failed")
            self.assertIn("download_stalled", view["error"] or "")
            tmp_root = self.models_dir / ".tmp"
            self.assertEqual(list(tmp_root.iterdir()) if tmp_root.exists() else [], [])
        finally:
            mgr.shutdown()

    def test_offline_prestaged_verification_on_restart(self) -> None:
        # 1. Valid offline pre-staged single-file model.
        vad_dir = self.models_dir / "silero-vad-v5" / "current"
        vad_dir.mkdir(parents=True, exist_ok=True)
        vad_url = self.catalog.get("silero-vad-v5").url  # type: ignore[union-attr]
        (vad_dir / "silero_vad.onnx").write_bytes(self.payloads[vad_url])

        # 2. Valid offline pre-staged multi-file model with manifest.sha256.json.
        stt_dir = self.models_dir / "sensevoice-small-int8" / "current"
        stt_dir.mkdir(parents=True, exist_ok=True)
        w_bytes = b"offline-stt-weights"
        t_bytes = b"offline-tokens"
        (stt_dir / "model.int8.onnx").write_bytes(w_bytes)
        (stt_dir / "tokens.txt").write_bytes(t_bytes)
        (stt_dir / OFFLINE_MANIFEST_FILENAME).write_text(
            json.dumps(
                {
                    "version": "v1",
                    "files": {
                        "model.int8.onnx": {"sha256": sha256_bytes(w_bytes), "size": len(w_bytes)},
                        "tokens.txt": {"sha256": sha256_bytes(t_bytes), "size": len(t_bytes)},
                    },
                }
            ),
            encoding="utf-8",
        )

        # 3. Corrupt offline pre-staged TTS model (tampered file vs manifest).
        tts_dir = self.models_dir / "kokoro-multi-lang-v1_1" / "current"
        tts_dir.mkdir(parents=True, exist_ok=True)
        (tts_dir / "model.onnx").write_bytes(b"corrupted-model-bytes")
        (tts_dir / "voices.bin").write_bytes(b"voices")
        (tts_dir / "tokens.txt").write_bytes(b"tokens")
        (tts_dir / OFFLINE_MANIFEST_FILENAME).write_text(
            json.dumps({"files": {"model.onnx": "0" * 64}}),
            encoding="utf-8",
        )

        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=FakeDownloader({}),
        )
        try:
            self.assertEqual(mgr.get_model_view("silero-vad-v5")["diskStatus"], "installed")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["diskStatus"], "installed")

            tts_view = mgr.get_model_view("kokoro-multi-lang-v1_1")
            self.assertEqual(tts_view["diskStatus"], "failed")
            self.assertIn("Checksum mismatch", tts_view["error"] or "")
        finally:
            mgr.shutdown()

    def test_corrupt_upgrade_preserves_previous_working_version(self) -> None:
        # Install v1 cleanly.
        backend = FakeRuntimeBackend()
        mgr_v1 = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=backend,
            downloader=FakeDownloader(self.payloads),
        )
        try:
            mgr_v1.perform_action("sensevoice-small-int8", "download")
            mgr_v1.wait_for_background_tasks("sensevoice-small-int8")
            self.assertEqual(mgr_v1.get_model_view("sensevoice-small-int8")["diskStatus"], "installed")
            v1_text = mgr_v1.transcribe("sensevoice-small-int8", make_pcm16_wav(), "zh")
            self.assertIn("stt-v1-weights", v1_text)
        finally:
            mgr_v1.shutdown()

        # Simulate restart with catalog bumped to v2, where v2 download is corrupted.
        v1_entry = self.catalog.get("sensevoice-small-int8")
        assert v1_entry is not None
        v2_corrupt_archive = b"not-even-a-valid-tar-bz2-payload-corrupt"
        v2_entry = CatalogModel(
            id=v1_entry.id,
            task=v1_entry.task,
            runtime_kind=v1_entry.runtime_kind,
            name=v1_entry.name,
            version="v2",
            url="https://example.test/stt-v2.tar.bz2",
            archive_format="tar.bz2",
            archive_strip_dir="stt-v2",
            required_files=v1_entry.required_files,
            languages=v1_entry.languages,
            license=v1_entry.license,
            platforms=v1_entry.platforms,
            size_bytes=len(v2_corrupt_archive),
            sha256="f" * 64,  # Guaranteed checksum mismatch
            exact_size=True,
            verified=False,
        )
        catalog_v2 = ModelCatalog(version="2026.12.16-v2", models=(v2_entry,))
        # Restart with catalog v2: v1 on disk stays verified & installed, and
        # triggering a normal `download` (no force needed) attempts v2 upgrade.
        mgr_upgrade = ModelManager(
            self.models_dir,
            catalog=catalog_v2,
            backend=backend,
            downloader=FakeDownloader({v2_entry.url: v2_corrupt_archive}),
        )
        try:
            self.assertEqual(mgr_upgrade.get_model_view("sensevoice-small-int8")["diskStatus"], "installed")
            mgr_upgrade.perform_action("sensevoice-small-int8", "download")
            mgr_upgrade.wait_for_background_tasks("sensevoice-small-int8")

            view = mgr_upgrade.get_model_view("sensevoice-small-int8")
            # Previous working version MUST remain installed and usable!
            self.assertEqual(view["diskStatus"], "installed")
            self.assertIn("checksum_mismatch", view["error"] or "")
            still_works = mgr_upgrade.transcribe("sensevoice-small-int8", make_pcm16_wav(), "zh")
            self.assertIn("stt-v1-weights", still_works)
        finally:
            mgr_upgrade.shutdown()

    def test_action_coalescing_download_and_warm(self) -> None:
        gate = threading.Event()
        first_chunk = threading.Event()

        def pause_once(_url: str, _total: int, _cancel: threading.Event) -> None:
            first_chunk.set()
            gate.wait(timeout=2.0)

        downloader = FakeDownloader(self.payloads, chunk_size=64, on_chunk=pause_once)
        backend = FakeRuntimeBackend(load_delay_s=0.05)
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=backend,
            downloader=downloader,
        )
        try:
            v1 = mgr.perform_action("sensevoice-small-int8", "download")
            self.assertTrue(first_chunk.wait(timeout=2.0))
            v2 = mgr.perform_action("sensevoice-small-int8", "download")
            self.assertEqual(v1["diskStatus"], "downloading")
            self.assertEqual(v2["diskStatus"], "downloading")
            gate.set()
            mgr.wait_for_background_tasks("sensevoice-small-int8")
            self.assertEqual(len(downloader.download_calls), 1)

            # Coalesce concurrent warm calls.
            w1 = mgr.perform_action("sensevoice-small-int8", "warm")
            w2 = mgr.perform_action("sensevoice-small-int8", "warm")
            self.assertIn(w1["memoryStatus"], ("loading", "ready"))
            self.assertIn(w2["memoryStatus"], ("loading", "ready"))
            mgr.wait_for_background_tasks("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")
            self.assertEqual(backend.load_counts["sensevoice-small-int8"], 1)
        finally:
            mgr.shutdown()


class ModelManagerV8Tests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.models_dir = Path(self.tmp_dir.name) / "models"
        self.catalog, self.payloads = build_test_fixtures()

    def tearDown(self) -> None:
        self.tmp_dir.cleanup()

    def _install_all(self, mgr: ModelManager) -> None:
        for model in self.catalog.list_models():
            mgr.perform_action(model.id, "download")
        mgr.wait_for_background_tasks()

    def test_active_lease_blocks_unload(self) -> None:
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=FakeDownloader(self.payloads),
            retention="resident",
        )
        try:
            self._install_all(mgr)
            mgr.acquire_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["activeLeases"], 1)

            with self.assertRaises(VoiceRuntimeError) as ctx:
                mgr.perform_action("sensevoice-small-int8", "unload")
            self.assertEqual(ctx.exception.status_code, 409)
            self.assertEqual(ctx.exception.code, "voice_model_in_use")

            mgr.release_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["activeLeases"], 0)

            unloaded = mgr.perform_action("sensevoice-small-int8", "unload")
            self.assertEqual(unloaded["memoryStatus"], "unloaded")
        finally:
            mgr.shutdown()

    def test_retention_release_balanced_and_resident(self) -> None:
        clock = VirtualClock(start=1000.0)
        backend = FakeRuntimeBackend()
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=backend,
            downloader=FakeDownloader(self.payloads),
            retention="release",
            idle_timeout_s=300.0,
            clock=clock,
            enable_idle_timers=False,
        )
        try:
            self._install_all(mgr)

            # 1. `release`: unloads immediately when leases drop to 0.
            mgr.acquire_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")
            mgr.release_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "unloaded")

            # 2. `balanced`: stays ready at 299s, unloads at 300s.
            mgr.set_retention("balanced")
            mgr.acquire_lease("sensevoice-small-int8")
            mgr.release_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")

            clock.advance(299.0)
            self.assertEqual(mgr.sweep_idle(), [])
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")

            clock.advance(1.0)
            self.assertEqual(mgr.sweep_idle(), ["sensevoice-small-int8"])
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "unloaded")

            # 3. `resident`: stays loaded even after 1000s idle.
            mgr.set_retention("resident")
            mgr.acquire_lease("sensevoice-small-int8")
            mgr.release_lease("sensevoice-small-int8")
            clock.advance(1000.0)
            self.assertEqual(mgr.sweep_idle(), [])
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")
        finally:
            mgr.shutdown()

    def test_balanced_real_idle_timer_unloads_automatically(self) -> None:
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(),
            downloader=FakeDownloader(self.payloads),
            retention="balanced",
            idle_timeout_s=0.08,
            enable_idle_timers=True,
        )
        try:
            self._install_all(mgr)
            mgr.acquire_lease("sensevoice-small-int8")
            mgr.release_lease("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")

            deadline = time.monotonic() + 1.5
            while time.monotonic() < deadline:
                if mgr.get_model_view("sensevoice-small-int8")["memoryStatus"] == "unloaded":
                    break
                time.sleep(0.02)
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "unloaded")
        finally:
            mgr.shutdown()

    def test_oom_evicts_idle_model_or_returns_busy(self) -> None:
        backend = FakeRuntimeBackend(max_loaded_models=1)
        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=backend,
            downloader=FakeDownloader(self.payloads),
            retention="resident",
        )
        try:
            self._install_all(mgr)

            # Warm STT model and leave it idle.
            mgr.perform_action("sensevoice-small-int8", "warm")
            mgr.wait_for_background_tasks("sensevoice-small-int8")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "ready")

            # Loading TTS hits simulated OOM -> evicts idle STT -> TTS succeeds!
            chunks = mgr.synthesize("kokoro-multi-lang-v1_1", "你好", "zf_001", "pcm")
            self.assertGreater(len(b"".join(chunks)), 0)
            self.assertEqual(mgr.get_model_view("kokoro-multi-lang-v1_1")["memoryStatus"], "ready")
            self.assertEqual(mgr.get_model_view("sensevoice-small-int8")["memoryStatus"], "unloaded")

            # Hold an active lease on TTS so it CANNOT be evicted -> STT load returns 503 voice_model_busy.
            mgr.acquire_lease("kokoro-multi-lang-v1_1")
            try:
                with self.assertRaises(VoiceRuntimeError) as ctx:
                    mgr.transcribe("sensevoice-small-int8", make_pcm16_wav(), "zh")
                self.assertEqual(ctx.exception.status_code, 503)
                self.assertEqual(ctx.exception.code, "voice_model_busy")
                self.assertEqual(mgr.get_model_view("kokoro-multi-lang-v1_1")["memoryStatus"], "ready")
            finally:
                mgr.release_lease("kokoro-multi-lang-v1_1")
        finally:
            mgr.shutdown()

    def test_concurrency_slot_queue_overflow_and_timeout(self) -> None:
        in_first = threading.Event()
        release_first = threading.Event()
        call_num = 0
        call_lock = threading.Lock()

        def hook(_model_id: str) -> None:
            nonlocal call_num
            with call_lock:
                call_num += 1
                current = call_num
            if current == 1:
                in_first.set()
                release_first.wait(timeout=3.0)

        mgr = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=FakeRuntimeBackend(infer_hook=hook),
            downloader=FakeDownloader(self.payloads),
            retention="resident",
            queue_timeout_s=0.15,
            max_inference_queue=2,
        )
        try:
            self._install_all(mgr)
            wav = make_pcm16_wav()
            results: dict[int, tuple[str, Any]] = {}

            def run_req(idx: int) -> None:
                try:
                    text = mgr.transcribe("sensevoice-small-int8", wav, "zh")
                    results[idx] = ("ok", text)
                except VoiceRuntimeError as exc:
                    results[idx] = ("err", (exc.status_code, exc.code))

            # Request 1 occupies the single active slot.
            t1 = threading.Thread(target=run_req, args=(1,))
            t1.start()
            self.assertTrue(in_first.wait(timeout=2.0))

            # Requests 2 and 3 fill the 2-item wait queue.
            t2 = threading.Thread(target=run_req, args=(2,))
            t3 = threading.Thread(target=run_req, args=(3,))
            t2.start()
            t3.start()
            time.sleep(0.03)

            # Request 4 overflows the queue and immediately gets 503 voice_model_busy.
            with self.assertRaises(VoiceRuntimeError) as overflow_ctx:
                mgr.transcribe("sensevoice-small-int8", wav, "zh")
            self.assertEqual(overflow_ctx.exception.status_code, 503)
            self.assertEqual(overflow_ctx.exception.code, "voice_model_busy")

            # Let requests 2 and 3 time out waiting (> 0.15s) while request 1 is still active.
            t2.join(timeout=2.0)
            t3.join(timeout=2.0)
            self.assertEqual(results[2], ("err", (503, "voice_model_busy")))
            self.assertEqual(results[3], ("err", (503, "voice_model_busy")))

            release_first.set()
            t1.join(timeout=2.0)
            self.assertEqual(results[1][0], "ok")
        finally:
            mgr.shutdown()


class VoiceLocalHttpServerTests(unittest.TestCase):
    def setUp(self) -> None:
        self.tmp_dir = tempfile.TemporaryDirectory()
        self.models_dir = Path(self.tmp_dir.name) / "models"
        self.catalog, self.payloads = build_test_fixtures()
        self.token = "super-secret-internal-voice-token-98765"
        self.backend = FakeRuntimeBackend()
        self.manager = ModelManager(
            self.models_dir,
            catalog=self.catalog,
            backend=self.backend,
            downloader=FakeDownloader(self.payloads),
            retention="resident",
            queue_timeout_s=0.2,
        )
        self.server = VoiceLocalHTTPServer(("127.0.0.1", 0), self.manager, auth_token=self.token)
        self.port = self.server.server_address[1]
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self) -> None:
        self.server.shutdown()
        self.server.server_close()
        self.thread.join(timeout=2.0)
        self.manager.shutdown()
        self.tmp_dir.cleanup()

    def _request(
        self,
        method: str,
        path: str,
        *,
        body: bytes | None = None,
        headers: dict[str, str] | None = None,
        auth: bool = True,
    ) -> tuple[int, dict[str, str], bytes]:
        conn = http.client.HTTPConnection("127.0.0.1", self.port, timeout=5.0)
        req_headers = dict(headers or {})
        if auth:
            req_headers["Authorization"] = f"Bearer {self.token}"
        if body is not None:
            req_headers["Content-Length"] = str(len(body))
        try:
            conn.request(method, path, body=body, headers=req_headers)
            resp = conn.getresponse()
            resp_headers = {k.lower(): v for k, v in resp.getheaders()}
            return resp.status, resp_headers, resp.read()
        finally:
            conn.close()

    def test_health_and_bearer_auth(self) -> None:
        # /health does not require auth.
        status, _hdrs, raw = self._request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        health = json.loads(raw.decode("utf-8"))
        self.assertEqual(health["status"], "ready")
        self.assertTrue(health["processAlive"])
        self.assertEqual(health["loadedModels"], [])
        self.assertEqual(health["catalogVersion"], CATALOG_VERSION)

        # /models requires auth.
        status, _, raw = self._request("GET", "/models", auth=False)
        self.assertEqual(status, 401)
        self.assertEqual(json.loads(raw)["code"], "unauthorized")

        # Wrong token returns 401.
        status, _, _ = self._request(
            "GET",
            "/models",
            auth=False,
            headers={"Authorization": "Bearer wrong-token"},
        )
        self.assertEqual(status, 401)

        # Valid token returns 200 with catalog models.
        status, _, raw = self._request("GET", "/models", auth=True)
        self.assertEqual(status, 200)
        models_view = json.loads(raw.decode("utf-8"))
        self.assertTrue(models_view["available"])
        self.assertEqual(models_view["health"], "ready")
        self.assertEqual(models_view["catalogVersion"], CATALOG_VERSION)
        self.assertEqual(len(models_view["models"]), 3)

    def test_models_actions_validation_and_lifecycle(self) -> None:
        # Disallow arbitrary URL / path injection.
        status, _, raw = self._request(
            "POST",
            "/models/actions",
            body=json.dumps(
                {
                    "modelId": "sensevoice-small-int8",
                    "action": "download",
                    "url": "https://evil.invalid/model.onnx",
                }
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 400)
        self.assertEqual(json.loads(raw)["code"], "invalid_request")

        # Unknown model -> 404.
        status, _, _ = self._request(
            "POST",
            "/models/actions",
            body=json.dumps({"modelId": "unknown-model", "action": "download"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 404)

        # Warm before download -> 409 voice_model_not_ready.
        status, _, raw = self._request(
            "POST",
            "/models/actions",
            body=json.dumps({"modelId": "sensevoice-small-int8", "action": "warm"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 409)
        self.assertEqual(json.loads(raw)["code"], "voice_model_not_ready")

        # Download -> 202, wait, warm -> 202, check /health loadedModels.
        status, _, raw = self._request(
            "POST",
            "/models/actions",
            body=json.dumps(
                {"modelId": "sensevoice-small-int8", "action": "download", "retention": "balanced"}
            ).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(raw)["retention"], "balanced")
        self.manager.wait_for_background_tasks("sensevoice-small-int8")

        status, _, _ = self._request(
            "POST",
            "/models/actions",
            body=json.dumps({"modelId": "sensevoice-small-int8", "action": "warm"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 202)
        self.manager.wait_for_background_tasks("sensevoice-small-int8")

        status, _, raw = self._request("GET", "/health", auth=False)
        self.assertEqual(status, 200)
        self.assertIn("sensevoice-small-int8", json.loads(raw)["loadedModels"])

        # Lease blocks unload via HTTP (409).
        self.manager.acquire_lease("sensevoice-small-int8")
        try:
            status, _, raw = self._request(
                "POST",
                "/models/actions",
                body=json.dumps({"modelId": "sensevoice-small-int8", "action": "unload"}).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(raw)["code"], "voice_model_in_use")
        finally:
            self.manager.release_lease("sensevoice-small-int8")

        status, _, raw = self._request(
            "POST",
            "/models/actions",
            body=json.dumps({"modelId": "sensevoice-small-int8", "action": "unload"}).encode("utf-8"),
            headers={"Content-Type": "application/json"},
        )
        self.assertEqual(status, 202)
        self.assertEqual(json.loads(raw)["memoryStatus"], "unloaded")

    def test_transcriptions_speech_errors_and_privacy_logging(self) -> None:
        # Capture all logs from outcomego.voice_local to verify privacy rules.
        log_records: list[str] = []

        class _CaptureHandler(logging.Handler):
            def emit(self, record: logging.LogRecord) -> None:
                log_records.append(self.format(record))

        capture = _CaptureHandler()
        vl_logger = logging.getLogger("outcomego.voice_local")
        vl_logger.addHandler(capture)
        vl_logger.setLevel(logging.DEBUG)
        try:
            # 1. Missing model -> 409 voice_model_not_ready for both STT and TTS.
            wav = make_pcm16_wav()
            ctype, body = encode_multipart(
                {"model": "sensevoice-small-int8", "language": "zh"},
                {"file": ("turn.wav", wav, "audio/wav")},
            )
            status, _, raw = self._request(
                "POST",
                "/v1/audio/transcriptions",
                body=body,
                headers={"Content-Type": ctype},
            )
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(raw)["code"], "voice_model_not_ready")

            status, _, raw = self._request(
                "POST",
                "/v1/audio/speech",
                body=json.dumps(
                    {
                        "model": "kokoro-multi-lang-v1_1",
                        "input": "CONFIDENTIAL_SPEECH_INPUT_XYZ",
                        "voice": "zf_001",
                        "response_format": "pcm",
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 409)
            self.assertEqual(json.loads(raw)["code"], "voice_model_not_ready")

            # 2. Download STT and TTS models.
            self.manager.perform_action("sensevoice-small-int8", "download")
            self.manager.perform_action("kokoro-multi-lang-v1_1", "download")
            self.manager.wait_for_background_tasks()

            # 3. Valid STT transcription -> 200 {"text": "..."}.
            status, _, raw = self._request(
                "POST",
                "/v1/audio/transcriptions",
                body=body,
                headers={"Content-Type": ctype},
            )
            self.assertEqual(status, 200)
            stt_json = json.loads(raw.decode("utf-8"))
            self.assertIn("transcript:sensevoice-small-int8", stt_json["text"])

            # 4. Invalid audio payload -> 400 voice_format_unsupported.
            bad_ctype, bad_body = encode_multipart(
                {"model": "sensevoice-small-int8"},
                {"file": ("bad.wav", b"corrupt-non-wav-bytes", "audio/wav")},
            )
            status, _, raw = self._request(
                "POST",
                "/v1/audio/transcriptions",
                body=bad_body,
                headers={"Content-Type": bad_ctype},
            )
            self.assertEqual(status, 400)
            self.assertEqual(json.loads(raw)["code"], "voice_format_unsupported")

            # 5. Valid TTS PCM -> 200 audio/pcm (24 kHz mono s16le).
            status, hdrs, pcm_bytes = self._request(
                "POST",
                "/v1/audio/speech",
                body=json.dumps(
                    {
                        "model": "kokoro-multi-lang-v1_1",
                        "input": "CONFIDENTIAL_SPEECH_INPUT_XYZ",
                        "voice": "zf_001",
                        "response_format": "pcm",
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(hdrs["content-type"], "audio/pcm")
            self.assertEqual(hdrs["x-audio-sample-rate"], "24000")
            self.assertEqual(hdrs["x-audio-channels"], "1")
            self.assertEqual(hdrs["x-audio-format"], "s16le")
            self.assertEqual(len(pcm_bytes), 480 * 2)

            # 6. Valid TTS WAV -> 200 audio/wav with valid RIFF header.
            status, hdrs, wav_bytes = self._request(
                "POST",
                "/v1/audio/speech",
                body=json.dumps(
                    {
                        "model": "kokoro-multi-lang-v1_1",
                        "input": "CONFIDENTIAL_SPEECH_INPUT_XYZ",
                        "voice": "af_heart",
                        "response_format": "wav",
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 200)
            self.assertEqual(hdrs["content-type"], "audio/wav")
            self.assertEqual(wav_bytes[:4], b"RIFF")
            self.assertEqual(wav_bytes[8:12], b"WAVE")
            parsed_samples, parsed_sr = parse_wav_pcm16_mono(wav_bytes, target_sample_rate=24000)
            self.assertEqual(parsed_sr, 24000)
            self.assertEqual(len(parsed_samples), 480)

            # 7. Unsupported TTS format -> 400 voice_format_unsupported.
            status, _, raw = self._request(
                "POST",
                "/v1/audio/speech",
                body=json.dumps(
                    {
                        "model": "kokoro-multi-lang-v1_1",
                        "input": "hello",
                        "voice": "zf_001",
                        "response_format": "mp3",
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 400)
            self.assertEqual(json.loads(raw)["code"], "voice_format_unsupported")

            # 8. Unknown voice -> 400 invalid_request.
            status, _, raw = self._request(
                "POST",
                "/v1/audio/speech",
                body=json.dumps(
                    {
                        "model": "kokoro-multi-lang-v1_1",
                        "input": "hello",
                        "voice": "unknown_voice_id",
                        "response_format": "pcm",
                    }
                ).encode("utf-8"),
                headers={"Content-Type": "application/json"},
            )
            self.assertEqual(status, 400)
            self.assertEqual(json.loads(raw)["code"], "invalid_request")

            # 9. Verify privacy: NO token, NO speech input, NO transcript in logs!
            combined_logs = "\n".join(log_records)
            self.assertNotIn(self.token, combined_logs)
            self.assertNotIn("CONFIDENTIAL_SPEECH_INPUT_XYZ", combined_logs)
            self.assertNotIn("transcript:sensevoice-small-int8", combined_logs)
        finally:
            vl_logger.removeHandler(capture)

    def test_http_returns_503_when_inference_slot_busy(self) -> None:
        self.manager.perform_action("sensevoice-small-int8", "download")
        self.manager.wait_for_background_tasks("sensevoice-small-int8")

        in_flight = threading.Event()
        release = threading.Event()
        first_call = True
        lock = threading.Lock()

        def slow_once(_model_id: str) -> None:
            nonlocal first_call
            with lock:
                mine = first_call
                first_call = False
            if mine:
                in_flight.set()
                release.wait(timeout=3.0)

        self.backend.infer_hook = slow_once
        wav = make_pcm16_wav()
        ctype, body = encode_multipart(
            {"model": "sensevoice-small-int8", "language": "zh"},
            {"file": ("turn.wav", wav, "audio/wav")},
        )

        first_result: dict[str, Any] = {}

        def send_first() -> None:
            st, _, raw = self._request(
                "POST",
                "/v1/audio/transcriptions",
                body=body,
                headers={"Content-Type": ctype},
            )
            first_result["status"] = st
            first_result["body"] = raw

        t1 = threading.Thread(target=send_first)
        t1.start()
        self.assertTrue(in_flight.wait(timeout=2.0))

        # Second HTTP request times out waiting (> 0.2s) -> 503 voice_model_busy.
        st2, _, raw2 = self._request(
            "POST",
            "/v1/audio/transcriptions",
            body=body,
            headers={"Content-Type": ctype},
        )
        self.assertEqual(st2, 503)
        self.assertEqual(json.loads(raw2)["code"], "voice_model_busy")

        release.set()
        t1.join(timeout=2.0)
        self.assertEqual(first_result["status"], 200)


if __name__ == "__main__":
    unittest.main()
