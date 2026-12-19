"""Model disk and memory lifecycle manager for OutcomeGo voice-local.

Handles:
- Pinned catalog downloads with disk headroom checks, progress tracking,
  stall timeout, cancellation, SHA-256 / manifest verification, and atomic swap.
- Preservation of the previous working version if an upgrade fails or corrupts.
- Startup verification of already-present or offline pre-staged models.
- Active lease refcounting, retention policies (`release`, `balanced`, `resident`),
  OOM idle-model eviction, and per-model inference slot queueing (1 active + 2 queued).
"""

from __future__ import annotations

import hashlib
import json
import os
import shutil
import socket
import tarfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid
from abc import ABC, abstractmethod
from collections import deque
from collections.abc import Callable, Iterator
from contextlib import contextmanager
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Literal

try:
    from .catalog import (
        DEFAULT_CATALOG,
        DEFAULT_RETENTION,
        VALID_RETENTIONS,
        CatalogModel,
        ModelCatalog,
        RetentionPolicy,
    )
    from .runtime import ModelRuntimeBackend, SherpaOnnxBackend, VoiceRuntimeError
except ImportError:  # pragma: no cover - direct script execution
    from catalog import (
        DEFAULT_CATALOG,
        DEFAULT_RETENTION,
        VALID_RETENTIONS,
        CatalogModel,
        ModelCatalog,
        RetentionPolicy,
    )
    from runtime import ModelRuntimeBackend, SherpaOnnxBackend, VoiceRuntimeError


DiskStatus = Literal["not_installed", "downloading", "verifying", "installed", "failed"]
MemoryStatus = Literal["unloaded", "loading", "ready", "failed"]
ModelAction = Literal["download", "cancel", "warm", "unload"]

VALID_ACTIONS: tuple[ModelAction, ...] = ("download", "cancel", "warm", "unload")
VERIFIED_MANIFEST_FILENAME = ".verified-manifest.json"
OFFLINE_MANIFEST_FILENAME = "manifest.sha256.json"
DEFAULT_IDLE_TIMEOUT_S = 300.0
DEFAULT_STALL_TIMEOUT_S = 60.0
DEFAULT_QUEUE_TIMEOUT_S = 2.0
DEFAULT_MAX_INFERENCE_QUEUE = 2
DEFAULT_DISK_HEADROOM_MULTIPLIER = 2.0
DOWNLOAD_CHUNK_SIZE = 65536


class DownloadCancelledError(Exception):
    """Raised when an in-flight model download is cancelled."""


class DownloadStallError(Exception):
    """Raised when no bytes arrive within the configured stall timeout."""


class ModelDownloader(ABC):
    """Pluggable downloader interface so tests never hit the network."""

    @abstractmethod
    def download(
        self,
        url: str,
        dest_path: Path,
        cancel_event: threading.Event,
        stall_timeout_s: float,
        on_progress: Callable[[int], None],
    ) -> int:
        """Download `url` to `dest_path`, invoking `on_progress(total_bytes)`."""


class UrllibModelDownloader(ModelDownloader):
    """Standard-library HTTP(S) streaming downloader with stall & cancel handling."""

    def download(
        self,
        url: str,
        dest_path: Path,
        cancel_event: threading.Event,
        stall_timeout_s: float,
        on_progress: Callable[[int], None],
    ) -> int:
        parsed = urllib.parse.urlparse(url)
        if parsed.scheme not in ("https", "http"):
            raise ValueError(f"Unsupported download scheme: {parsed.scheme}")

        req = urllib.request.Request(
            url,
            headers={"User-Agent": "OutcomeGo-VoiceLocal/1.0"},
        )
        total = 0
        socket_poll_s = min(max(0.1, stall_timeout_s), 1.0)
        last_data_at = time.monotonic()

        with urllib.request.urlopen(req, timeout=stall_timeout_s) as resp:
            raw_sock = getattr(getattr(resp, "fp", None), "raw", None)
            sock = getattr(raw_sock, "_sock", None)
            if sock is not None and hasattr(sock, "settimeout"):
                sock.settimeout(socket_poll_s)

            with dest_path.open("wb") as out:
                while True:
                    if cancel_event.is_set():
                        raise DownloadCancelledError("Download cancelled")
                    try:
                        chunk = resp.read(DOWNLOAD_CHUNK_SIZE)
                    except (TimeoutError, socket.timeout) as exc:
                        if cancel_event.is_set():
                            raise DownloadCancelledError("Download cancelled") from exc
                        if (time.monotonic() - last_data_at) >= stall_timeout_s:
                            raise DownloadStallError(
                                f"Download stalled for {stall_timeout_s:.1f}s without data"
                            ) from exc
                        continue

                    if not chunk:
                        break
                    last_data_at = time.monotonic()
                    out.write(chunk)
                    total += len(chunk)
                    on_progress(total)

        if cancel_event.is_set():
            raise DownloadCancelledError("Download cancelled")
        return total


class _QueueTicket:
    __slots__ = ("granted", "cancelled")

    def __init__(self) -> None:
        self.granted = False
        self.cancelled = False


class InferenceSlotGate:
    """FIFO concurrency gate: 1 active slot + bounded wait queue with timeout."""

    def __init__(
        self,
        *,
        max_active: int = 1,
        max_queued: int = DEFAULT_MAX_INFERENCE_QUEUE,
        queue_timeout_s: float = DEFAULT_QUEUE_TIMEOUT_S,
        clock: Callable[[], float] = time.monotonic,
    ) -> None:
        self._max_active = max(1, max_active)
        self._max_queued = max(0, max_queued)
        self._queue_timeout_s = max(0.001, queue_timeout_s)
        self._clock = clock
        self._cond = threading.Condition()
        self._active = 0
        self._queue: deque[_QueueTicket] = deque()

    def acquire(self) -> None:
        with self._cond:
            if self._active < self._max_active and not self._queue:
                self._active += 1
                return

            if len(self._queue) >= self._max_queued:
                raise VoiceRuntimeError(
                    "voice_model_busy",
                    503,
                    "Model inference queue is full",
                    retryable=True,
                )

            ticket = _QueueTicket()
            self._queue.append(ticket)
            deadline = self._clock() + self._queue_timeout_s

            while not ticket.granted:
                remaining = deadline - self._clock()
                if remaining <= 0:
                    ticket.cancelled = True
                    try:
                        self._queue.remove(ticket)
                    except ValueError:
                        pass
                    if ticket.granted:
                        # Promoted concurrently right at timeout; release cleanly.
                        self._release_locked()
                        return
                    raise VoiceRuntimeError(
                        "voice_model_busy",
                        503,
                        "Timed out waiting for model inference slot",
                        retryable=True,
                    )
                self._cond.wait(timeout=remaining)

    def release(self) -> None:
        with self._cond:
            self._release_locked()

    def _release_locked(self) -> None:
        while self._queue:
            nxt = self._queue.popleft()
            if nxt.cancelled:
                continue
            nxt.granted = True
            self._cond.notify_all()
            return
        self._active = max(0, self._active - 1)
        self._cond.notify_all()

    @contextmanager
    def slot(self) -> Iterator[None]:
        self.acquire()
        try:
            yield
        finally:
            self.release()


@dataclass
class _ModelState:
    entry: CatalogModel
    disk_status: DiskStatus = "not_installed"
    memory_status: MemoryStatus = "unloaded"
    downloaded_bytes: int = 0
    active_leases: int = 0
    error: str | None = None
    installed_version: str | None = None
    handle: Any | None = None
    last_used_at: float = 0.0
    idle_timer: threading.Timer | None = None
    download_thread: threading.Thread | None = None
    download_cancel: threading.Event | None = None
    warm_thread: threading.Thread | None = None
    load_cond: threading.Condition = field(default_factory=threading.Condition)
    slot_gate: InferenceSlotGate = field(default_factory=InferenceSlotGate)


def _sha256_file(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open("rb") as fh:
        while True:
            chunk = fh.read(DOWNLOAD_CHUNK_SIZE)
            if not chunk:
                break
            digest.update(chunk)
    return digest.hexdigest()


def _extract_tar_bz2_safe(
    archive_path: Path,
    dest_dir: Path,
    strip_dir: str | None,
) -> None:
    """Safely extract a `.tar.bz2` archive, rejecting symlinks and path traversal."""
    dest_root = dest_dir.resolve()
    with tarfile.open(archive_path, "r:bz2") as tf:
        members = tf.getmembers()
        for member in members:
            if member.issym() or member.islnk() or member.isdev() or member.isfifo():
                raise ValueError("Archive contains unsupported special file or symlink")
            raw_name = member.name.lstrip("./")
            if not raw_name or raw_name.startswith("/"):
                if member.isdir() and member.name in (".", "./"):
                    continue
                raise ValueError("Archive contains absolute or empty path")

            parts = Path(raw_name).parts
            if any(part in ("..", "") for part in parts):
                raise ValueError("Archive contains path traversal segment")

            if strip_dir and parts and parts[0] == strip_dir:
                parts = parts[1:]
                if not parts:
                    continue

            rel_path = Path(*parts)
            target = (dest_root / rel_path).resolve()
            if not target.is_relative_to(dest_root):
                raise ValueError("Archive member escapes destination directory")

            if member.isdir():
                target.mkdir(parents=True, exist_ok=True)
            elif member.isfile():
                target.parent.mkdir(parents=True, exist_ok=True)
                extracted = tf.extractfile(member)
                if extracted is None:
                    raise ValueError(f"Failed to read archive member: {rel_path}")
                with extracted, target.open("wb") as out:
                    shutil.copyfileobj(extracted, out, length=DOWNLOAD_CHUNK_SIZE)


def _parse_manifest_entries(manifest_path: Path) -> tuple[dict[str, tuple[str, int | None]], str | None, str | None]:
    """Parse `.verified-manifest.json` or `manifest.sha256.json`.

    Returns `(files_map, artifact_sha256, version)` where `files_map` maps
    relative file path -> `(expected_sha256, optional_expected_size)`.
    """
    try:
        data = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception as exc:
        raise ValueError(f"Corrupt manifest JSON: {manifest_path.name}") from exc

    if not isinstance(data, dict):
        raise ValueError(f"Invalid manifest root object: {manifest_path.name}")

    artifact_sha256 = data.get("artifactSha256")
    if artifact_sha256 is not None and not isinstance(artifact_sha256, str):
        raise ValueError("Invalid artifactSha256 in manifest")

    version = data.get("version")
    if version is not None and not isinstance(version, str):
        raise ValueError("Invalid version in manifest")

    raw_files = data.get("files") if "files" in data else data
    if not isinstance(raw_files, dict):
        raise ValueError("Manifest files section must be an object")

    parsed: dict[str, tuple[str, int | None]] = {}
    for rel, spec in raw_files.items():
        if not isinstance(rel, str) or not rel:
            raise ValueError("Invalid file key in manifest")
        if rel in ("catalogVersion", "modelId", "version", "artifactSha256"):
            continue
        if isinstance(spec, str):
            parsed[rel] = (spec.lower(), None)
        elif isinstance(spec, dict) and isinstance(spec.get("sha256"), str):
            size_val = spec.get("size")
            if size_val is not None and not isinstance(size_val, int):
                raise ValueError(f"Invalid size for {rel} in manifest")
            parsed[rel] = (spec["sha256"].lower(), size_val)
        else:
            raise ValueError(f"Invalid manifest entry for {rel}")
    return parsed, artifact_sha256, version


def _verify_model_directory(entry: CatalogModel, model_dir: Path) -> tuple[int, str | None]:
    """Verify all required files and checksums in `model_dir`.

    Returns `(total_bytes, manifest_version)`. Raises `ValueError` on any corruption.
    """
    if not model_dir.exists() or not model_dir.is_dir():
        raise ValueError("Model directory is missing")

    resolved_root = model_dir.resolve()
    verified_sizes: dict[str, int] = {}

    for rel in entry.required_files:
        candidate = (resolved_root / rel)
        if candidate.is_symlink():
            raise ValueError(f"Required model file must not be a symlink: {rel}")
        resolved_file = candidate.resolve()
        if not resolved_file.is_relative_to(resolved_root):
            raise ValueError(f"Required model file escapes model directory: {rel}")
        if not resolved_file.is_file():
            raise ValueError(f"Missing required model file: {rel}")
        size = resolved_file.stat().st_size
        if size <= 0:
            raise ValueError(f"Required model file is empty: {rel}")
        verified_sizes[rel] = size

    # Verify manifest if present (written on download or supplied offline).
    manifest_version: str | None = None
    verified_via_manifest = False
    for manifest_name in (VERIFIED_MANIFEST_FILENAME, OFFLINE_MANIFEST_FILENAME):
        manifest_path = resolved_root / manifest_name
        if not manifest_path.exists():
            continue
        files_map, artifact_sha256, version = _parse_manifest_entries(manifest_path)
        if version:
            manifest_version = version
        same_version = version is None or version == entry.version
        if (
            same_version
            and entry.sha256
            and artifact_sha256
            and artifact_sha256.lower() != entry.sha256.lower()
        ):
            raise ValueError("Manifest artifact SHA-256 does not match catalog")
        for rel, (expected_sha, expected_size) in files_map.items():
            file_path = (resolved_root / rel).resolve()
            if not file_path.is_relative_to(resolved_root) or not file_path.is_file():
                raise ValueError(f"Manifest file missing: {rel}")
            actual_size = file_path.stat().st_size
            if expected_size is not None and actual_size != expected_size:
                raise ValueError(f"File size mismatch for {rel}")
            actual_sha = _sha256_file(file_path)
            if actual_sha.lower() != expected_sha.lower():
                raise ValueError(f"Checksum mismatch for {rel}")
            verified_sizes[rel] = actual_size
        verified_via_manifest = True

    same_version_on_disk = manifest_version is None or manifest_version == entry.version

    # Single-file catalog entries with a pinned SHA-256 are verified directly when
    # on the current catalog version or when pre-staged without a prior-version manifest.
    if entry.archive_format == "none" and entry.sha256 and (same_version_on_disk or not verified_via_manifest):
        single_path = resolved_root / entry.required_files[0]
        actual = _sha256_file(single_path)
        if actual.lower() != entry.sha256.lower():
            raise ValueError("Checksum mismatch for single-file model")
        if entry.exact_size and single_path.stat().st_size != entry.size_bytes:
            raise ValueError("File size mismatch for single-file model")

    # Per-file pinned SHA-256 checks if declared on the catalog entry.
    if entry.file_sha256 and (same_version_on_disk or not verified_via_manifest):
        for rel, expected_sha in entry.file_sha256.items():
            file_path = (resolved_root / rel).resolve()
            if not file_path.is_relative_to(resolved_root) or not file_path.is_file():
                raise ValueError(f"Missing checksummed file: {rel}")
            actual = _sha256_file(file_path)
            if actual.lower() != expected_sha.lower():
                raise ValueError(f"Checksum mismatch for {rel}")
            verified_sizes[rel] = file_path.stat().st_size

    total_bytes = sum(verified_sizes.values())
    return total_bytes, manifest_version


def _write_verified_manifest(
    entry: CatalogModel,
    catalog_version: str,
    target_dir: Path,
    artifact_sha256: str,
) -> None:
    """Record per-file SHA-256 digests into `.verified-manifest.json` before swap."""
    files_record: dict[str, dict[str, Any]] = {}
    resolved_root = target_dir.resolve()
    for rel in entry.required_files:
        file_path = (resolved_root / rel).resolve()
        files_record[rel] = {
            "sha256": _sha256_file(file_path),
            "size": file_path.stat().st_size,
        }
    manifest = {
        "catalogVersion": catalog_version,
        "modelId": entry.id,
        "version": entry.version,
        "artifactSha256": artifact_sha256,
        "files": files_record,
    }
    (resolved_root / VERIFIED_MANIFEST_FILENAME).write_text(
        json.dumps(manifest, indent=2, sort_keys=True),
        encoding="utf-8",
    )


class ModelManager:
    """Coordinates disk storage, verification, memory loading, and concurrency."""

    def __init__(
        self,
        models_dir: str | Path = "/models",
        *,
        catalog: ModelCatalog = DEFAULT_CATALOG,
        backend: ModelRuntimeBackend | None = None,
        downloader: ModelDownloader | None = None,
        retention: RetentionPolicy = DEFAULT_RETENTION,
        idle_timeout_s: float = DEFAULT_IDLE_TIMEOUT_S,
        stall_timeout_s: float = DEFAULT_STALL_TIMEOUT_S,
        queue_timeout_s: float = DEFAULT_QUEUE_TIMEOUT_S,
        max_inference_queue: int = DEFAULT_MAX_INFERENCE_QUEUE,
        disk_headroom_multiplier: float = DEFAULT_DISK_HEADROOM_MULTIPLIER,
        disk_usage_fn: Callable[[Path], Any] = shutil.disk_usage,
        clock: Callable[[], float] = time.monotonic,
        enable_idle_timers: bool = True,
    ) -> None:
        if retention not in VALID_RETENTIONS:
            raise ValueError(f"Invalid retention policy: {retention}")

        self.models_dir = Path(models_dir)
        self.catalog = catalog
        self.backend = backend or SherpaOnnxBackend()
        self.downloader = downloader or UrllibModelDownloader()
        self._retention: RetentionPolicy = retention
        self.idle_timeout_s = max(0.01, float(idle_timeout_s))
        self.stall_timeout_s = max(0.05, float(stall_timeout_s))
        self.queue_timeout_s = max(0.01, float(queue_timeout_s))
        self.max_inference_queue = max(0, int(max_inference_queue))
        self.disk_headroom_multiplier = max(1.0, float(disk_headroom_multiplier))
        self._disk_usage_fn = disk_usage_fn
        self._clock = clock
        self._enable_idle_timers = enable_idle_timers

        self._lock = threading.RLock()
        self._storage_healthy = True
        self._storage_error: str | None = None
        self._states: dict[str, _ModelState] = {}

        for entry in self.catalog.list_models():
            self._states[entry.id] = _ModelState(
                entry=entry,
                slot_gate=InferenceSlotGate(
                    max_active=1,
                    max_queued=self.max_inference_queue,
                    queue_timeout_s=self.queue_timeout_s,
                    clock=self._clock,
                ),
            )

        self._init_storage_and_scan()

    def _init_storage_and_scan(self) -> None:
        try:
            self.models_dir.mkdir(parents=True, exist_ok=True)
            tmp_dir = self.models_dir / ".tmp"
            if tmp_dir.exists():
                shutil.rmtree(tmp_dir, ignore_errors=True)
            self._storage_healthy = os.access(self.models_dir, os.R_OK | os.W_OK)
            self._storage_error = None if self._storage_healthy else "Models directory is not writable"
        except OSError as exc:
            self._storage_healthy = False
            self._storage_error = f"Models directory inaccessible ({type(exc).__name__})"
            return

        self.scan_disk()

    def scan_disk(self) -> None:
        """Scan `<models_dir>/<model_id>/current` and verify all pre-staged models."""
        with self._lock:
            for model_id, state in self._states.items():
                if state.disk_status in ("downloading", "verifying"):
                    continue
                current_path = self._current_dir(model_id)
                if not current_path.exists():
                    state.disk_status = "not_installed"
                    state.downloaded_bytes = 0
                    state.installed_version = None
                    state.error = None
                    continue

                try:
                    total_bytes, manifest_version = _verify_model_directory(state.entry, current_path)
                except ValueError as exc:
                    state.disk_status = "failed"
                    state.downloaded_bytes = 0
                    state.installed_version = None
                    state.error = f"verification_failed: {exc}"
                else:
                    state.disk_status = "installed"
                    state.downloaded_bytes = total_bytes
                    state.installed_version = manifest_version or state.entry.version
                    state.error = None

    def _current_dir(self, model_id: str) -> Path:
        return self.models_dir / model_id / "current"

    def _releases_dir(self, model_id: str) -> Path:
        return self.models_dir / model_id / "releases"

    def _tmp_root(self) -> Path:
        return self.models_dir / ".tmp"

    @property
    def retention(self) -> RetentionPolicy:
        with self._lock:
            return self._retention

    def set_retention(self, retention: RetentionPolicy) -> None:
        if retention not in VALID_RETENTIONS:
            raise VoiceRuntimeError(
                "invalid_request",
                400,
                f"Invalid retention policy: {retention}",
            )
        to_unload: list[tuple[CatalogModel, Any]] = []
        with self._lock:
            self._retention = retention
            for state in self._states.values():
                self._cancel_idle_timer_locked(state)
                if state.memory_status == "ready" and state.active_leases == 0:
                    if retention == "release":
                        handle = state.handle
                        state.handle = None
                        state.memory_status = "unloaded"
                        if handle is not None:
                            to_unload.append((state.entry, handle))
                    elif retention == "balanced":
                        self._schedule_idle_timer_locked(state)
        for entry, handle in to_unload:
            self._safe_unload_backend(entry, handle)

    def get_health(self) -> dict[str, Any]:
        with self._lock:
            loaded = [
                model_id
                for model_id, state in self._states.items()
                if state.memory_status == "ready"
            ]
            status = "ready" if self._storage_healthy else "degraded"
            return {
                "status": status,
                "processAlive": True,
                "loadedModels": loaded,
                "catalogVersion": self.catalog.version,
            }

    def get_models_view(self) -> dict[str, Any]:
        with self._lock:
            health = "ready" if self._storage_healthy else "degraded"
            result: dict[str, Any] = {
                "available": True,
                "health": health,
                "catalogVersion": self.catalog.version,
                "retention": self._retention,
                "models": [self._serialize_model_locked(state) for state in self._states.values()],
            }
            if self._storage_error:
                result["error"] = self._storage_error
            return result

    def get_model_view(self, model_id: str) -> dict[str, Any]:
        with self._lock:
            state = self._require_state_locked(model_id)
            return self._serialize_model_locked(state)

    def _serialize_model_locked(self, state: _ModelState) -> dict[str, Any]:
        entry = state.entry
        view: dict[str, Any] = {
            "id": entry.id,
            "task": entry.task,
            "name": entry.name,
            "version": entry.version,
            "languages": list(entry.languages),
            "license": entry.license,
            "platforms": list(entry.platforms),
            "verified": entry.verified,
            "recommended": entry.recommended,
            "sizeBytes": entry.size_bytes,
            "downloadedBytes": state.downloaded_bytes,
            "diskStatus": state.disk_status,
            "memoryStatus": state.memory_status,
            "activeLeases": state.active_leases,
            "error": state.error,
        }
        if entry.voices:
            view["voices"] = [v.to_public_dict() for v in entry.voices]
        return view

    def _require_state_locked(self, model_id: str) -> _ModelState:
        state = self._states.get(model_id)
        if state is None:
            raise VoiceRuntimeError(
                "model_not_found",
                404,
                f"Unknown model id: {model_id}",
            )
        return state

    def perform_action(
        self,
        model_id: str,
        action: str,
        *,
        retention: str | None = None,
        force: bool = False,
    ) -> dict[str, Any]:
        """Execute a management action (`download`, `cancel`, `warm`, `unload`)."""
        if action not in VALID_ACTIONS:
            raise VoiceRuntimeError(
                "invalid_request",
                400,
                f"Unsupported model action: {action}",
            )
        if retention is not None:
            if retention not in VALID_RETENTIONS:
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Unsupported retention policy: {retention}",
                )
            self.set_retention(retention)  # type: ignore[arg-type]

        if action == "download":
            return self._start_download(model_id, force=force)
        if action == "cancel":
            return self._cancel_download(model_id)
        if action == "warm":
            return self._start_warm(model_id)
        return self._unload_model(model_id)

    def _start_download(self, model_id: str, *, force: bool = False) -> dict[str, Any]:
        with self._lock:
            state = self._require_state_locked(model_id)
            # Coalesce concurrent downloads for the same model.
            if state.disk_status in ("downloading", "verifying"):
                return self._serialize_model_locked(state)

            # Coalesce duplicate download on an already-installed current version
            # unless an upgrade (version bump) or explicit force re-download is requested.
            if (
                not force
                and state.disk_status == "installed"
                and state.installed_version == state.entry.version
            ):
                return self._serialize_model_locked(state)

            had_working_version = state.disk_status == "installed"
            prev_downloaded = state.downloaded_bytes
            prev_version = state.installed_version

            # Check available disk space before starting download.
            required_bytes = int(state.entry.size_bytes * self.disk_headroom_multiplier)
            try:
                usage = self._disk_usage_fn(self.models_dir)
                free_bytes = int(usage.free)
            except OSError as exc:
                err_msg = f"insufficient_disk_space: unable to inspect disk ({type(exc).__name__})"
                if had_working_version:
                    state.error = err_msg
                else:
                    state.disk_status = "failed"
                    state.downloaded_bytes = 0
                    state.error = err_msg
                return self._serialize_model_locked(state)

            if free_bytes < required_bytes:
                err_msg = (
                    f"insufficient_disk_space: need {required_bytes} bytes, "
                    f"only {free_bytes} bytes free"
                )
                if had_working_version:
                    state.error = err_msg
                else:
                    state.disk_status = "failed"
                    state.downloaded_bytes = 0
                    state.error = err_msg
                return self._serialize_model_locked(state)

            cancel_event = threading.Event()
            state.disk_status = "downloading"
            state.downloaded_bytes = 0
            state.error = None
            state.download_cancel = cancel_event

            worker = threading.Thread(
                target=self._download_worker,
                args=(model_id, cancel_event, had_working_version, prev_downloaded, prev_version),
                name=f"voice-download-{model_id}",
                daemon=True,
            )
            state.download_thread = worker
            worker.start()
            return self._serialize_model_locked(state)

    def _download_worker(
        self,
        model_id: str,
        cancel_event: threading.Event,
        had_working_version: bool,
        prev_downloaded: int,
        prev_version: str | None,
    ) -> None:
        staging_dir = self._tmp_root() / f"{model_id}-{uuid.uuid4().hex}"
        try:
            with self._lock:
                entry = self._states[model_id].entry

            staging_dir.mkdir(parents=True, exist_ok=True)
            artifact_path = staging_dir / "artifact.part"

            def on_progress(total_bytes: int) -> None:
                with self._lock:
                    st = self._states[model_id]
                    if st.download_cancel is cancel_event:
                        st.downloaded_bytes = total_bytes

            downloaded_total = self.downloader.download(
                entry.url,
                artifact_path,
                cancel_event,
                self.stall_timeout_s,
                on_progress,
            )

            if cancel_event.is_set():
                raise DownloadCancelledError("Download cancelled")

            with self._lock:
                st = self._states[model_id]
                st.disk_status = "verifying"
                st.downloaded_bytes = downloaded_total

            if entry.exact_size and downloaded_total != entry.size_bytes:
                raise ValueError(
                    f"size_mismatch: expected {entry.size_bytes} bytes, got {downloaded_total}"
                )

            actual_sha256 = _sha256_file(artifact_path)
            if entry.sha256 and actual_sha256.lower() != entry.sha256.lower():
                raise ValueError("checksum_mismatch: downloaded artifact SHA-256 mismatch")

            if cancel_event.is_set():
                raise DownloadCancelledError("Download cancelled")

            unpacked_dir = staging_dir / "unpacked"
            unpacked_dir.mkdir(parents=True, exist_ok=True)
            if entry.archive_format == "tar.bz2":
                _extract_tar_bz2_safe(artifact_path, unpacked_dir, entry.archive_strip_dir)
            elif entry.archive_format == "none":
                target_file = unpacked_dir / entry.required_files[0]
                target_file.parent.mkdir(parents=True, exist_ok=True)
                shutil.move(str(artifact_path), str(target_file))
            else:
                raise ValueError(f"Unsupported archive format: {entry.archive_format}")

            if cancel_event.is_set():
                raise DownloadCancelledError("Download cancelled")

            total_verified_bytes, _ = _verify_model_directory(entry, unpacked_dir)
            _write_verified_manifest(entry, self.catalog.version, unpacked_dir, actual_sha256)

            if cancel_event.is_set():
                raise DownloadCancelledError("Download cancelled")

            self._atomic_install_dir(model_id, unpacked_dir)

            with self._lock:
                st = self._states[model_id]
                st.disk_status = "installed"
                st.downloaded_bytes = max(downloaded_total, total_verified_bytes)
                st.installed_version = entry.version
                st.error = None
                if st.download_cancel is cancel_event:
                    st.download_cancel = None
                    st.download_thread = None

        except DownloadCancelledError:
            with self._lock:
                st = self._states[model_id]
                if had_working_version:
                    st.disk_status = "installed"
                    st.downloaded_bytes = prev_downloaded
                    st.installed_version = prev_version
                    st.error = None
                else:
                    st.disk_status = "not_installed"
                    st.downloaded_bytes = 0
                    st.installed_version = None
                    st.error = None
                if st.download_cancel is cancel_event:
                    st.download_cancel = None
                    st.download_thread = None
        except DownloadStallError as exc:
            self._record_download_failure(
                model_id,
                cancel_event,
                had_working_version,
                prev_downloaded,
                prev_version,
                f"download_stalled: {exc}",
            )
        except Exception as exc:
            self._record_download_failure(
                model_id,
                cancel_event,
                had_working_version,
                prev_downloaded,
                prev_version,
                f"download_failed: {exc}",
            )
        finally:
            shutil.rmtree(staging_dir, ignore_errors=True)

    def _record_download_failure(
        self,
        model_id: str,
        cancel_event: threading.Event,
        had_working_version: bool,
        prev_downloaded: int,
        prev_version: str | None,
        error_message: str,
    ) -> None:
        with self._lock:
            st = self._states[model_id]
            if had_working_version:
                # Preserve previous working version on disk so inference keeps working.
                st.disk_status = "installed"
                st.downloaded_bytes = prev_downloaded
                st.installed_version = prev_version
                st.error = error_message
            else:
                st.disk_status = "failed"
                st.downloaded_bytes = 0
                st.installed_version = None
                st.error = error_message
            if st.download_cancel is cancel_event:
                st.download_cancel = None
                st.download_thread = None

    def _atomic_install_dir(self, model_id: str, unpacked_dir: Path) -> None:
        """Atomically promote verified `unpacked_dir` to `<models_dir>/<model_id>/current`."""
        model_root = self.models_dir / model_id
        releases_dir = self._releases_dir(model_id)
        releases_dir.mkdir(parents=True, exist_ok=True)

        release_name = f"rel-{uuid.uuid4().hex}"
        release_path = releases_dir / release_name
        os.replace(unpacked_dir, release_path)

        current_path = self._current_dir(model_id)
        relative_target = os.path.join("releases", release_name)
        tmp_link = model_root / f".current.next-{uuid.uuid4().hex}"

        if current_path.exists() and not current_path.is_symlink():
            # Existing offline pre-staged real directory: move aside first, then link.
            backup_path = releases_dir / f"preexisting-{uuid.uuid4().hex}"
            os.replace(current_path, backup_path)
            try:
                os.symlink(relative_target, tmp_link)
                os.replace(tmp_link, current_path)
            except Exception:
                if tmp_link.is_symlink():
                    tmp_link.unlink(missing_ok=True)
                os.replace(backup_path, current_path)
                raise
        else:
            os.symlink(relative_target, tmp_link)
            try:
                os.replace(tmp_link, current_path)
            except Exception:
                tmp_link.unlink(missing_ok=True)
                raise

    def _cancel_download(self, model_id: str) -> dict[str, Any]:
        with self._lock:
            state = self._require_state_locked(model_id)
            if state.download_cancel is not None:
                state.download_cancel.set()
            return self._serialize_model_locked(state)

    def _start_warm(self, model_id: str) -> dict[str, Any]:
        with self._lock:
            state = self._require_state_locked(model_id)
            if state.disk_status != "installed":
                raise VoiceRuntimeError(
                    "voice_model_not_ready",
                    409,
                    f"Model {model_id} is not installed",
                )
            # Coalesce duplicate warm calls when already loading or ready.
            if state.memory_status in ("loading", "ready"):
                return self._serialize_model_locked(state)

            state.memory_status = "loading"
            state.error = None
            worker = threading.Thread(
                target=self._warm_worker,
                args=(model_id,),
                name=f"voice-warm-{model_id}",
                daemon=True,
            )
            state.warm_thread = worker
            worker.start()
            return self._serialize_model_locked(state)

    def _warm_worker(self, model_id: str) -> None:
        try:
            self._load_model_into_memory(model_id)
        except VoiceRuntimeError:
            pass
        finally:
            with self._lock:
                st = self._states[model_id]
                st.warm_thread = None

    def _load_model_into_memory(self, model_id: str) -> Any:
        """Load model with OOM idle-eviction fallback. Caller has marked `loading`."""
        with self._lock:
            state = self._states[model_id]
            entry = state.entry
            model_dir = self._current_dir(model_id)

        try:
            handle = self._load_with_oom_eviction(entry, model_dir)
        except VoiceRuntimeError as exc:
            with self._lock:
                st = self._states[model_id]
                st.memory_status = "failed"
                st.error = f"{exc.code}: {exc.message}"
            with state.load_cond:
                state.load_cond.notify_all()
            raise
        except Exception as exc:
            err = VoiceRuntimeError(
                "voice_model_not_ready",
                409,
                f"Failed to load model ({type(exc).__name__})",
            )
            with self._lock:
                st = self._states[model_id]
                st.memory_status = "failed"
                st.error = f"{err.code}: {err.message}"
            with state.load_cond:
                state.load_cond.notify_all()
            raise err from exc

        with self._lock:
            st = self._states[model_id]
            st.handle = handle
            st.memory_status = "ready"
            st.error = None
            st.last_used_at = self._clock()
            if st.active_leases == 0 and self._retention == "balanced":
                self._schedule_idle_timer_locked(st)
        with state.load_cond:
            state.load_cond.notify_all()
        return handle

    def _load_with_oom_eviction(self, entry: CatalogModel, model_dir: Path) -> Any:
        """Attempt `backend.load_model`, evicting idle models on OOM / memory pressure."""
        while True:
            try:
                return self.backend.load_model(entry, model_dir)
            except Exception as exc:
                is_oom = isinstance(exc, MemoryError) or (
                    isinstance(exc, VoiceRuntimeError)
                    and exc.code in ("oom", "voice_model_busy")
                )
                if not is_oom:
                    raise

                evicted = self._evict_one_idle_model(exclude_id=entry.id)
                if not evicted:
                    raise VoiceRuntimeError(
                        "voice_model_busy",
                        503,
                        "Insufficient memory to load model; no idle models available to evict",
                        retryable=True,
                    ) from exc

    def _evict_one_idle_model(self, *, exclude_id: str) -> bool:
        victim: tuple[CatalogModel, Any] | None = None
        with self._lock:
            candidates = [
                st
                for mid, st in self._states.items()
                if mid != exclude_id and st.memory_status == "ready" and st.active_leases == 0
            ]
            if not candidates:
                return False
            candidates.sort(key=lambda s: s.last_used_at)
            chosen = candidates[0]
            self._cancel_idle_timer_locked(chosen)
            handle = chosen.handle
            chosen.handle = None
            chosen.memory_status = "unloaded"
            if handle is not None:
                victim = (chosen.entry, handle)

        if victim is not None:
            self._safe_unload_backend(victim[0], victim[1])
        return True

    def _unload_model(self, model_id: str) -> dict[str, Any]:
        victim: tuple[CatalogModel, Any] | None = None
        with self._lock:
            state = self._require_state_locked(model_id)
            if state.active_leases > 0:
                raise VoiceRuntimeError(
                    "voice_model_in_use",
                    409,
                    f"Model {model_id} has {state.active_leases} active lease(s) and cannot be unloaded",
                    retryable=True,
                )
            self._cancel_idle_timer_locked(state)
            if state.handle is not None:
                victim = (state.entry, state.handle)
                state.handle = None
            if state.memory_status != "loading":
                state.memory_status = "unloaded"
            view = self._serialize_model_locked(state)

        if victim is not None:
            self._safe_unload_backend(victim[0], victim[1])
        return view

    def _safe_unload_backend(self, entry: CatalogModel, handle: Any) -> None:
        try:
            self.backend.unload_model(entry, handle)
        except Exception:
            pass

    def _cancel_idle_timer_locked(self, state: _ModelState) -> None:
        if state.idle_timer is not None:
            state.idle_timer.cancel()
            state.idle_timer = None

    def _schedule_idle_timer_locked(self, state: _ModelState) -> None:
        self._cancel_idle_timer_locked(state)
        if not self._enable_idle_timers:
            return
        timer = threading.Timer(self.idle_timeout_s, self._on_idle_timeout, args=(state.entry.id,))
        timer.daemon = True
        state.idle_timer = timer
        timer.start()

    def _on_idle_timeout(self, model_id: str) -> None:
        self.sweep_idle(target_model_id=model_id)

    def sweep_idle(self, *, target_model_id: str | None = None) -> list[str]:
        """Unload idle models whose inactivity reached `idle_timeout_s` under `balanced`."""
        unloaded_ids: list[str] = []
        victims: list[tuple[CatalogModel, Any]] = []
        now = self._clock()
        with self._lock:
            if self._retention != "balanced":
                return []
            model_ids = [target_model_id] if target_model_id is not None else list(self._states.keys())
            for mid in model_ids:
                state = self._states.get(mid)
                if state is None:
                    continue
                if state.memory_status != "ready" or state.active_leases > 0:
                    continue
                elapsed = now - state.last_used_at
                if elapsed + 1e-6 < self.idle_timeout_s:
                    continue
                self._cancel_idle_timer_locked(state)
                handle = state.handle
                state.handle = None
                state.memory_status = "unloaded"
                unloaded_ids.append(mid)
                if handle is not None:
                    victims.append((state.entry, handle))

        for entry, handle in victims:
            self._safe_unload_backend(entry, handle)
        return unloaded_ids

    def acquire_lease(self, model_id: str, *, auto_load: bool = True) -> Any:
        """Increment active leases and ensure the model is loaded in memory."""
        need_load = False
        wait_loading = False
        with self._lock:
            state = self._require_state_locked(model_id)
            if state.disk_status != "installed":
                raise VoiceRuntimeError(
                    "voice_model_not_ready",
                    409,
                    f"Model {model_id} is not installed",
                )
            state.active_leases += 1
            self._cancel_idle_timer_locked(state)

            if state.memory_status == "ready" and state.handle is not None:
                return state.handle
            if state.memory_status == "loading":
                wait_loading = True
            elif auto_load:
                state.memory_status = "loading"
                state.error = None
                need_load = True
            else:
                state.active_leases -= 1
                raise VoiceRuntimeError(
                    "voice_model_not_ready",
                    409,
                    f"Model {model_id} is not loaded",
                )

        try:
            if need_load:
                return self._load_model_into_memory(model_id)

            if wait_loading:
                with state.load_cond:
                    while True:
                        with self._lock:
                            if state.memory_status == "ready" and state.handle is not None:
                                return state.handle
                            if state.memory_status != "loading":
                                err_text = state.error or "Model failed to load"
                                if err_text.startswith("voice_model_busy"):
                                    raise VoiceRuntimeError(
                                        "voice_model_busy",
                                        503,
                                        "Model failed to load due to resource pressure",
                                        retryable=True,
                                    )
                                raise VoiceRuntimeError(
                                    "voice_model_not_ready",
                                    409,
                                    "Model is not ready",
                                )
                        state.load_cond.wait(timeout=0.5)
        except Exception:
            self.release_lease(model_id)
            raise

    def release_lease(self, model_id: str) -> None:
        """Decrement active leases and apply retention policy when leases reach zero."""
        victim: tuple[CatalogModel, Any] | None = None
        with self._lock:
            state = self._states.get(model_id)
            if state is None:
                return
            state.active_leases = max(0, state.active_leases - 1)
            state.last_used_at = self._clock()

            if state.active_leases == 0 and state.memory_status == "ready":
                if self._retention == "release":
                    self._cancel_idle_timer_locked(state)
                    if state.handle is not None:
                        victim = (state.entry, state.handle)
                        state.handle = None
                    state.memory_status = "unloaded"
                elif self._retention == "balanced":
                    self._schedule_idle_timer_locked(state)
                # `resident` keeps the model loaded without scheduling an idle timer.

        if victim is not None:
            self._safe_unload_backend(victim[0], victim[1])

    @contextmanager
    def use_model_for_inference(self, model_id: str) -> Iterator[tuple[CatalogModel, Any]]:
        """Acquire a lease, ensure loaded, and acquire the per-model inference slot."""
        with self._lock:
            state = self._require_state_locked(model_id)
            entry = state.entry
            gate = state.slot_gate

        handle = self.acquire_lease(model_id, auto_load=True)
        try:
            with gate.slot():
                yield entry, handle
        finally:
            self.release_lease(model_id)

    def transcribe(self, model_id: str, wav_bytes: bytes, language: str | None = None) -> str:
        """Run STT transcription while holding a model lease and inference slot."""
        with self._lock:
            state = self._require_state_locked(model_id)
            if state.entry.task != "stt":
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Model {model_id} does not support transcription",
                )
        with self.use_model_for_inference(model_id) as (entry, handle):
            return self.backend.transcribe(entry, handle, wav_bytes, language)

    def synthesize(
        self,
        model_id: str,
        text: str,
        voice_id: str | None,
        response_format: Literal["pcm", "wav"] = "pcm",
    ) -> list[bytes]:
        """Run TTS synthesis while holding a model lease and inference slot.

        Returns collected audio chunks before releasing the lease and slot.
        """
        if response_format not in ("pcm", "wav"):
            raise VoiceRuntimeError(
                "voice_format_unsupported",
                400,
                "Supported response_format values are pcm and wav",
            )
        with self._lock:
            state = self._require_state_locked(model_id)
            entry = state.entry
            if entry.task != "tts":
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Model {model_id} does not support speech synthesis",
                )
            voice = entry.resolve_voice(voice_id)
            if voice is None:
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Unknown voice for model {model_id}",
                )

        with self.use_model_for_inference(model_id) as (resolved_entry, handle):
            return list(
                self.backend.synthesize(
                    resolved_entry,
                    handle,
                    text,
                    voice,
                    response_format,
                )
            )

    def wait_for_background_tasks(self, model_id: str | None = None, timeout_s: float = 10.0) -> None:
        """Join active download/warm threads (helper for tests and clean shutdown)."""
        deadline = time.monotonic() + timeout_s
        ids = [model_id] if model_id is not None else list(self._states.keys())
        for mid in ids:
            with self._lock:
                st = self._states.get(mid)
                if st is None:
                    continue
                threads = [t for t in (st.download_thread, st.warm_thread) if t is not None]
            for thread in threads:
                remaining = max(0.0, deadline - time.monotonic())
                thread.join(timeout=remaining)

    def shutdown(self) -> None:
        """Cancel pending downloads, stop idle timers, and unload models cleanly."""
        victims: list[tuple[CatalogModel, Any]] = []
        with self._lock:
            for state in self._states.values():
                if state.download_cancel is not None:
                    state.download_cancel.set()
                self._cancel_idle_timer_locked(state)
                if state.handle is not None:
                    victims.append((state.entry, state.handle))
                    state.handle = None
                    state.memory_status = "unloaded"

        self.wait_for_background_tasks(timeout_s=5.0)
        for entry, handle in victims:
            self._safe_unload_backend(entry, handle)
