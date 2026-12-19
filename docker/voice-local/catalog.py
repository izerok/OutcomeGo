"""Pinned model catalog for OutcomeGo's optional local voice service.

All model downloads and runtime loads are strictly constrained to entries
declared in this catalog. Arbitrary URLs or filesystem paths from API requests
are never accepted.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

CATALOG_VERSION = "2026.12.15-v1"

ModelTask = Literal["stt", "tts", "vad"]
RuntimeKind = Literal["sensevoice", "whisper", "kokoro", "silero_vad"]
ArchiveFormat = Literal["tar.bz2", "none"]
RetentionPolicy = Literal["release", "balanced", "resident"]

VALID_RETENTIONS: tuple[RetentionPolicy, ...] = ("release", "balanced", "resident")
DEFAULT_RETENTION: RetentionPolicy = "balanced"


@dataclass(frozen=True)
class VoiceDefinition:
    """Single TTS voice mapped to a runtime speaker ID."""

    id: str
    name: str
    language: str
    gender: str
    speaker_id: int

    def to_public_dict(self) -> dict[str, Any]:
        return {
            "id": self.id,
            "name": self.name,
            "language": self.language,
            "gender": self.gender,
        }


@dataclass(frozen=True)
class CatalogModel:
    """Pinned model specification in the local voice catalog."""

    id: str
    task: ModelTask
    runtime_kind: RuntimeKind
    name: str
    version: str
    url: str
    archive_format: ArchiveFormat
    required_files: tuple[str, ...]
    languages: tuple[str, ...]
    license: str
    platforms: tuple[str, ...]
    size_bytes: int
    # Exact SHA-256 hex digest of the downloadable archive/file when pinned.
    # None indicates hardware benchmark / weight download has not yet been
    # authorized to record the upstream release digest; offline pre-staged
    # manifests (manifest.sha256.json) are still strictly verified.
    sha256: str | None = None
    # Optional per-file SHA-256 map relative to the active model directory.
    file_sha256: dict[str, str] | None = None
    exact_size: bool = False
    archive_strip_dir: str | None = None
    voices: tuple[VoiceDefinition, ...] = ()
    verified: bool = False
    recommended: bool = False
    sample_rate: int = 16000
    notes: str = ""

    def default_voice(self) -> VoiceDefinition | None:
        return self.voices[0] if self.voices else None

    def resolve_voice(self, voice_id: str | None) -> VoiceDefinition | None:
        if not self.voices:
            return None
        if voice_id is None or voice_id.strip() == "":
            return self.voices[0]
        target = voice_id.strip()
        for voice in self.voices:
            if voice.id == target:
                return voice
        return None


# Kokoro multi-lang v1_1 (103 speakers in sherpa-onnx):
#   0-1: American English female (af_maple=0, af_sol=1)
#   2:   British English female (bf_vale=2)
#   3-57:  Mandarin Chinese female (zf_001..zf_099 sorted)
#   58-102: Mandarin Chinese male (zm_009..zm_100 sorted)
# Compatibility aliases (af_heart, af_bella, am_adam) are also mapped to valid
# speaker slots within the 103-speaker table so cross-client presets resolve cleanly.
KOKORO_V1_1_VOICES: tuple[VoiceDefinition, ...] = (
    VoiceDefinition(id="zf_001", name="Chinese Female 001", language="zh-CN", gender="female", speaker_id=3),
    VoiceDefinition(id="zf_002", name="Chinese Female 002", language="zh-CN", gender="female", speaker_id=4),
    VoiceDefinition(id="zf_003", name="Chinese Female 003", language="zh-CN", gender="female", speaker_id=5),
    VoiceDefinition(id="zf_004", name="Chinese Female 004", language="zh-CN", gender="female", speaker_id=6),
    VoiceDefinition(id="zm_001", name="Chinese Male 001", language="zh-CN", gender="male", speaker_id=58),
    VoiceDefinition(id="zm_002", name="Chinese Male 002", language="zh-CN", gender="male", speaker_id=59),
    VoiceDefinition(id="zm_003", name="Chinese Male 003", language="zh-CN", gender="male", speaker_id=60),
    VoiceDefinition(id="zm_004", name="Chinese Male 004", language="zh-CN", gender="male", speaker_id=61),
    VoiceDefinition(id="af_maple", name="English Female (Maple)", language="en-US", gender="female", speaker_id=0),
    VoiceDefinition(id="af_sol", name="English Female (Sol)", language="en-US", gender="female", speaker_id=1),
    VoiceDefinition(id="bf_vale", name="British Female (Vale)", language="en-GB", gender="female", speaker_id=2),
    VoiceDefinition(id="af_heart", name="English Female (Heart)", language="en-US", gender="female", speaker_id=0),
    VoiceDefinition(id="af_bella", name="English Female (Bella)", language="en-US", gender="female", speaker_id=1),
    VoiceDefinition(id="am_adam", name="English Male (Adam)", language="en-US", gender="male", speaker_id=58),
)


DEFAULT_MODELS: tuple[CatalogModel, ...] = (
    CatalogModel(
        id="sensevoice-small-int8",
        task="stt",
        runtime_kind="sensevoice",
        name="SenseVoice Small (INT8)",
        version="2024-07-17",
        url=(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
            "sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17.tar.bz2"
        ),
        archive_format="tar.bz2",
        archive_strip_dir="sherpa-onnx-sense-voice-zh-en-ja-ko-yue-int8-2024-07-17",
        required_files=("model.int8.onnx", "tokens.txt"),
        languages=("zh", "en", "ja", "ko", "yue"),
        license="MIT / Apache-2.0",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=162_000_000,
        sha256=None,
        verified=False,
        recommended=False,
        sample_rate=16000,
        notes="Hardware benchmark pending authorized weight download.",
    ),
    CatalogModel(
        id="whisper-large-v3-turbo-int8",
        task="stt",
        runtime_kind="whisper",
        name="Whisper Large v3 Turbo (INT8)",
        version="2024-10-01",
        url=(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/"
            "sherpa-onnx-whisper-turbo.tar.bz2"
        ),
        archive_format="tar.bz2",
        archive_strip_dir="sherpa-onnx-whisper-turbo",
        required_files=(
            "turbo-encoder.int8.onnx",
            "turbo-decoder.int8.onnx",
            "turbo-tokens.txt",
        ),
        languages=("zh", "en"),
        license="MIT",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=540_000_000,
        sha256=None,
        verified=False,
        recommended=False,
        sample_rate=16000,
        notes="Hardware benchmark pending authorized weight download.",
    ),
    CatalogModel(
        id="kokoro-multi-lang-v1_1",
        task="tts",
        runtime_kind="kokoro",
        name="Kokoro Multi-Lang v1.1",
        version="v1.1",
        url=(
            "https://github.com/k2-fsa/sherpa-onnx/releases/download/tts-models/"
            "kokoro-multi-lang-v1_1.tar.bz2"
        ),
        archive_format="tar.bz2",
        archive_strip_dir="kokoro-multi-lang-v1_1",
        required_files=("model.onnx", "voices.bin", "tokens.txt"),
        languages=("zh", "en"),
        license="Apache-2.0",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=345_000_000,
        sha256=None,
        voices=KOKORO_V1_1_VOICES,
        verified=False,
        recommended=False,
        sample_rate=24000,
        notes="Hardware benchmark pending authorized weight download.",
    ),
    CatalogModel(
        id="silero-vad-v5",
        task="vad",
        runtime_kind="silero_vad",
        name="Silero VAD v5",
        version="v5.1.2",
        url="https://github.com/snakers4/silero-vad/raw/v5.1.2/src/silero_vad/data/silero_vad.onnx",
        archive_format="none",
        required_files=("silero_vad.onnx",),
        languages=("multi",),
        license="MIT",
        platforms=("linux/amd64", "linux/arm64"),
        size_bytes=2_330_000,
        sha256=None,
        verified=False,
        recommended=False,
        sample_rate=16000,
        notes="16 kHz 512-sample frame ONNX VAD; hardware benchmark pending.",
    ),
)


@dataclass(frozen=True)
class ModelCatalog:
    """Immutable lookup table of allowed local voice models."""

    version: str = CATALOG_VERSION
    models: tuple[CatalogModel, ...] = DEFAULT_MODELS
    _by_id: dict[str, CatalogModel] = field(init=False, repr=False, compare=False)

    def __post_init__(self) -> None:
        index: dict[str, CatalogModel] = {}
        for model in self.models:
            if model.id in index:
                raise ValueError(f"Duplicate catalog model id: {model.id}")
            index[model.id] = model
        object.__setattr__(self, "_by_id", index)

    def get(self, model_id: str) -> CatalogModel | None:
        if not isinstance(model_id, str):
            return None
        return self._by_id.get(model_id)

    def list_models(self) -> list[CatalogModel]:
        return list(self.models)


DEFAULT_CATALOG = ModelCatalog()
