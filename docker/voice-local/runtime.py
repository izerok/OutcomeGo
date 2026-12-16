"""Inference runtime adapters and WAV/PCM helpers for OutcomeGo voice-local.

`sherpa_onnx` is imported lazily inside `SherpaOnnxBackend` so unit tests and
control-plane tooling run cleanly on hosts where `sherpa-onnx` is not installed.
"""

from __future__ import annotations

import array
import os
import struct
import sys
from abc import ABC, abstractmethod
from collections.abc import Iterator, Sequence
from pathlib import Path
from typing import Any, Literal

try:
    from .catalog import CatalogModel, VoiceDefinition
except ImportError:  # pragma: no cover - direct script execution
    from catalog import CatalogModel, VoiceDefinition


PCM_CHUNK_BYTES = 4800  # 100 ms of 24 kHz mono 16-bit PCM (2400 samples * 2 bytes)
TARGET_STT_SAMPLE_RATE = 16000
TARGET_TTS_SAMPLE_RATE = 24000


class VoiceRuntimeError(Exception):
    """Structured error carrying an OutcomeGo error code and HTTP status."""

    def __init__(
        self,
        code: str,
        status_code: int,
        message: str,
        *,
        retryable: bool = False,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.status_code = status_code
        self.message = message
        self.retryable = retryable


def parse_wav_pcm16_mono(
    wav_bytes: bytes,
    target_sample_rate: int = TARGET_STT_SAMPLE_RATE,
) -> tuple[list[float], int]:
    """Parse a 16-bit PCM WAV (8-48 kHz, mono or stereo) into float samples.

    Returns `(samples, target_sample_rate)` with sample values in `[-1.0, 1.0]`.
    Raises `VoiceRuntimeError("voice_format_unsupported", 400, ...)` on invalid
    headers, compressed audio, unsupported channel/bit depth, or truncated data.
    """
    if len(wav_bytes) < 44:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "WAV payload is too short",
        )
    if wav_bytes[0:4] != b"RIFF" or wav_bytes[8:12] != b"WAVE":
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "Input audio must be a RIFF/WAVE PCM16 file",
        )

    offset = 12
    total_len = len(wav_bytes)
    audio_format: int | None = None
    channels: int | None = None
    sample_rate: int | None = None
    bits_per_sample: int | None = None
    data_payload: bytes | None = None

    while offset + 8 <= total_len:
        chunk_id = wav_bytes[offset : offset + 4]
        chunk_size = struct.unpack_from("<I", wav_bytes, offset + 4)[0]
        chunk_start = offset + 8
        chunk_end = chunk_start + chunk_size

        if chunk_end > total_len:
            raise VoiceRuntimeError(
                "voice_format_unsupported",
                400,
                "WAV chunk is truncated",
            )

        if chunk_id == b"fmt ":
            if chunk_size < 16:
                raise VoiceRuntimeError(
                    "voice_format_unsupported",
                    400,
                    "WAV fmt chunk is malformed",
                )
            audio_format, channels, sample_rate, _byte_rate, _block_align, bits_per_sample = (
                struct.unpack_from("<HHIIHH", wav_bytes, chunk_start)
            )
        elif chunk_id == b"data":
            data_payload = wav_bytes[chunk_start:chunk_end]
            break

        # RIFF chunks are word-aligned (padded by 1 byte when chunk_size is odd).
        offset = chunk_end + (chunk_size & 1)

    if audio_format is None or channels is None or sample_rate is None or bits_per_sample is None:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "WAV is missing required fmt chunk",
        )
    if data_payload is None:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "WAV is missing required data chunk",
        )
    if audio_format != 1 or bits_per_sample != 16:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "Only uncompressed 16-bit PCM WAV is supported",
        )
    if channels not in (1, 2):
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "Only mono or stereo WAV input is supported",
        )
    if sample_rate < 8000 or sample_rate > 48000:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "WAV sample rate must be between 8000 and 48000 Hz",
        )

    frame_bytes = channels * 2
    if len(data_payload) % frame_bytes != 0:
        raise VoiceRuntimeError(
            "voice_format_unsupported",
            400,
            "WAV PCM data length is not aligned to sample width",
        )

    pcm = array.array("h")
    pcm.frombytes(data_payload)
    if sys.byteorder != "little":
        pcm.byteswap()

    if channels == 1:
        mono = [sample / 32768.0 for sample in pcm]
    else:
        mono = [
            ((pcm[i] + pcm[i + 1]) * 0.5) / 32768.0
            for i in range(0, len(pcm), 2)
        ]

    if sample_rate == target_sample_rate or len(mono) <= 1:
        return mono, target_sample_rate

    return _linear_resample(mono, sample_rate, target_sample_rate), target_sample_rate


def _linear_resample(
    samples: Sequence[float],
    src_rate: int,
    dst_rate: int,
) -> list[float]:
    """Resample mono float audio using linear interpolation."""
    if src_rate == dst_rate or not samples:
        return list(samples)
    src_len = len(samples)
    if src_len == 1:
        return [float(samples[0])]
    dst_len = max(1, int(round(src_len * dst_rate / src_rate)))
    ratio = src_rate / dst_rate
    out: list[float] = [0.0] * dst_len
    last_idx = src_len - 1
    for i in range(dst_len):
        pos = i * ratio
        idx = int(pos)
        if idx >= last_idx:
            out[i] = float(samples[last_idx])
        else:
            frac = pos - idx
            out[i] = float(samples[idx]) * (1.0 - frac) + float(samples[idx + 1]) * frac
    return out


def resample_float_to_pcm16_24k(
    samples: Sequence[float],
    src_sample_rate: int,
    target_sample_rate: int = TARGET_TTS_SAMPLE_RATE,
) -> bytes:
    """Convert float audio in `[-1.0, 1.0]` to 24 kHz mono signed 16-bit LE PCM."""
    if src_sample_rate <= 0:
        raise VoiceRuntimeError("voice_tts_failed", 500, "Invalid synthesized sample rate")

    resampled = (
        samples
        if src_sample_rate == target_sample_rate
        else _linear_resample(samples, src_sample_rate, target_sample_rate)
    )

    pcm = array.array("h")
    for sample in resampled:
        clamped = max(-1.0, min(1.0, float(sample)))
        scaled = int(round(clamped * 32767.0))
        if scaled < -32768:
            scaled = -32768
        elif scaled > 32767:
            scaled = 32767
        pcm.append(scaled)
    if sys.byteorder != "little":
        pcm.byteswap()
    return pcm.tobytes()


def wrap_pcm16_as_wav(
    pcm_bytes: bytes,
    sample_rate: int = TARGET_TTS_SAMPLE_RATE,
    channels: int = 1,
) -> bytes:
    """Wrap raw signed 16-bit little-endian PCM bytes in a standard RIFF/WAVE header."""
    bits_per_sample = 16
    byte_rate = sample_rate * channels * (bits_per_sample // 8)
    block_align = channels * (bits_per_sample // 8)
    data_size = len(pcm_bytes)
    riff_size = 36 + data_size
    header = struct.pack(
        "<4sI4s4sIHHIIHH4sI",
        b"RIFF",
        riff_size,
        b"WAVE",
        b"fmt ",
        16,
        1,  # PCM
        channels,
        sample_rate,
        byte_rate,
        block_align,
        bits_per_sample,
        b"data",
        data_size,
    )
    return header + pcm_bytes


class ModelRuntimeBackend(ABC):
    """Pluggable inference engine interface for model loading and execution."""

    @abstractmethod
    def load_model(self, entry: CatalogModel, model_dir: Path) -> Any:
        """Load model weights from `model_dir` into memory and return an opaque handle."""

    @abstractmethod
    def unload_model(self, entry: CatalogModel, handle: Any) -> None:
        """Release runtime resources held by `handle`."""

    @abstractmethod
    def transcribe(
        self,
        entry: CatalogModel,
        handle: Any,
        wav_bytes: bytes,
        language: str | None,
    ) -> str:
        """Transcribe 16 kHz mono PCM16 WAV bytes into text."""

    @abstractmethod
    def synthesize(
        self,
        entry: CatalogModel,
        handle: Any,
        text: str,
        voice: VoiceDefinition,
        response_format: Literal["pcm", "wav"],
    ) -> Iterator[bytes]:
        """Synthesize text into chunks of 24 kHz mono PCM16 (`pcm`) or WAV (`wav`)."""


class SherpaOnnxBackend(ModelRuntimeBackend):
    """CPU-only sherpa-onnx inference adapter."""

    def __init__(self, num_threads: int | None = None) -> None:
        if num_threads is not None:
            self.num_threads = max(1, int(num_threads))
        else:
            env_threads = os.environ.get("VOICE_LOCAL_NUM_THREADS")
            if env_threads and env_threads.isdigit():
                self.num_threads = max(1, int(env_threads))
            else:
                self.num_threads = max(1, min(4, os.cpu_count() or 2))

    @staticmethod
    def _import_sherpa() -> Any:
        try:
            import sherpa_onnx  # type: ignore[import-not-found]
        except ImportError as exc:
            raise VoiceRuntimeError(
                "voice_model_not_ready",
                409,
                "sherpa_onnx runtime is not installed in this environment",
            ) from exc
        return sherpa_onnx

    def load_model(self, entry: CatalogModel, model_dir: Path) -> Any:
        sherpa_onnx = self._import_sherpa()

        if entry.runtime_kind == "sensevoice":
            return sherpa_onnx.OfflineRecognizer.from_sense_voice(
                model=str(model_dir / "model.int8.onnx"),
                tokens=str(model_dir / "tokens.txt"),
                num_threads=self.num_threads,
                use_itn=True,
                provider="cpu",
            )

        if entry.runtime_kind == "whisper":
            return sherpa_onnx.OfflineRecognizer.from_whisper(
                encoder=str(model_dir / "turbo-encoder.int8.onnx"),
                decoder=str(model_dir / "turbo-decoder.int8.onnx"),
                tokens=str(model_dir / "turbo-tokens.txt"),
                num_threads=self.num_threads,
                provider="cpu",
            )

        if entry.runtime_kind == "kokoro":
            data_dir = model_dir / "espeak-ng-data"
            dict_dir = model_dir / "dict"
            lexicon_candidates = [
                str(model_dir / name)
                for name in ("lexicon-us-en.txt", "lexicon-zh.txt")
                if (model_dir / name).is_file()
            ]
            kokoro_cfg = sherpa_onnx.OfflineTtsKokoroModelConfig(
                model=str(model_dir / "model.onnx"),
                voices=str(model_dir / "voices.bin"),
                tokens=str(model_dir / "tokens.txt"),
                data_dir=str(data_dir) if data_dir.is_dir() else "",
                dict_dir=str(dict_dir) if dict_dir.is_dir() else "",
                lexicon=",".join(lexicon_candidates),
            )
            model_cfg = sherpa_onnx.OfflineTtsModelConfig(
                kokoro=kokoro_cfg,
                num_threads=self.num_threads,
                provider="cpu",
            )
            tts_cfg = sherpa_onnx.OfflineTtsConfig(model=model_cfg)
            return sherpa_onnx.OfflineTts(tts_cfg)

        if entry.runtime_kind == "silero_vad":
            vad_cfg = sherpa_onnx.VadModelConfig(
                silero_vad=sherpa_onnx.SileroVadModelConfig(
                    model=str(model_dir / "silero_vad.onnx"),
                    threshold=0.5,
                    min_silence_duration=0.25,
                    min_speech_duration=0.25,
                    window_size=512,
                ),
                sample_rate=TARGET_STT_SAMPLE_RATE,
                num_threads=1,
                provider="cpu",
            )
            return sherpa_onnx.VoiceActivityDetector(vad_cfg, buffer_size_in_seconds=30.0)

        raise VoiceRuntimeError(
            "voice_model_not_ready",
            409,
            f"Unsupported runtime kind: {entry.runtime_kind}",
        )

    def unload_model(self, entry: CatalogModel, handle: Any) -> None:
        # Dropping the Python reference allows C++ bindings to release ONNX sessions.
        del entry, handle

    def transcribe(
        self,
        entry: CatalogModel,
        handle: Any,
        wav_bytes: bytes,
        language: str | None,
    ) -> str:
        del language  # SenseVoice auto-detects language; Whisper uses model config.
        if entry.task != "stt":
            raise VoiceRuntimeError(
                "invalid_request",
                400,
                f"Model {entry.id} is not an STT model",
            )
        samples, sample_rate = parse_wav_pcm16_mono(wav_bytes, TARGET_STT_SAMPLE_RATE)
        if not samples:
            return ""
        try:
            stream = handle.create_stream()
            stream.accept_waveform(sample_rate, samples)
            handle.decode_stream(stream)
            return str(stream.result.text).strip()
        except VoiceRuntimeError:
            raise
        except Exception as exc:
            raise VoiceRuntimeError(
                "voice_stt_failed",
                500,
                f"Local STT inference failed ({type(exc).__name__})",
                retryable=True,
            ) from exc

    def synthesize(
        self,
        entry: CatalogModel,
        handle: Any,
        text: str,
        voice: VoiceDefinition,
        response_format: Literal["pcm", "wav"],
    ) -> Iterator[bytes]:
        if entry.task != "tts":
            raise VoiceRuntimeError(
                "invalid_request",
                400,
                f"Model {entry.id} is not a TTS model",
            )
        if response_format not in ("pcm", "wav"):
            raise VoiceRuntimeError(
                "voice_format_unsupported",
                400,
                "Supported response formats are pcm and wav",
            )
        try:
            audio = handle.generate(text, sid=voice.speaker_id, speed=1.0)
            pcm_bytes = resample_float_to_pcm16_24k(
                audio.samples,
                int(audio.sample_rate),
                TARGET_TTS_SAMPLE_RATE,
            )
        except VoiceRuntimeError:
            raise
        except Exception as exc:
            raise VoiceRuntimeError(
                "voice_tts_failed",
                500,
                f"Local TTS inference failed ({type(exc).__name__})",
                retryable=True,
            ) from exc

        if response_format == "wav":
            yield wrap_pcm16_as_wav(pcm_bytes, sample_rate=TARGET_TTS_SAMPLE_RATE, channels=1)
            return

        for offset in range(0, len(pcm_bytes), PCM_CHUNK_BYTES):
            yield pcm_bytes[offset : offset + PCM_CHUNK_BYTES]
