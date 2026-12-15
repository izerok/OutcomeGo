"""Threaded HTTP server for OutcomeGo's optional local voice service.

Endpoints:
- GET  /health                    (unauthenticated liveness/readiness probe)
- GET  /models                    (catalog + disk/memory state)
- POST /models/actions            (download / cancel / warm / unload)
- POST /v1/audio/transcriptions   (OpenAI-compatible multipart WAV -> JSON text)
- POST /v1/audio/speech           (OpenAI-compatible JSON -> 24 kHz PCM16 or WAV)

Privacy rule: never log raw audio bytes, transcript text, speech input text,
or authentication tokens.
"""

from __future__ import annotations

import hmac
import json
import logging
import os
import signal
import sys
import time
from email.parser import BytesParser
from email.policy import default as email_default_policy
from http import HTTPStatus
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from typing import Any
from urllib.parse import urlsplit

try:
    from .catalog import DEFAULT_RETENTION, VALID_RETENTIONS, RetentionPolicy
    from .manager import ModelManager
    from .runtime import TARGET_TTS_SAMPLE_RATE, VoiceRuntimeError
except ImportError:  # pragma: no cover - direct script execution
    from catalog import DEFAULT_RETENTION, VALID_RETENTIONS, RetentionPolicy
    from manager import ModelManager
    from runtime import TARGET_TTS_SAMPLE_RATE, VoiceRuntimeError


MAX_JSON_BODY_BYTES = 256 * 1024  # 256 KiB
MAX_TRANSCRIPTION_BODY_BYTES = 4 * 1024 * 1024  # 4 MiB (60s 16kHz PCM16 WAV ~ 1.92 MiB)
MAX_SPEECH_INPUT_CHARS = 4096
FORBIDDEN_ACTION_KEYS = frozenset({"url", "downloadUrl", "path", "filePath", "modelsDir", "source"})

logger = logging.getLogger("outcomego.voice_local")


def parse_multipart_form_data(
    content_type: str,
    body: bytes,
) -> tuple[dict[str, str], dict[str, bytes]]:
    """Parse `multipart/form-data` using the stdlib MIME parser (Python 3.11+)."""
    lowered = content_type.lower()
    if not lowered.startswith("multipart/form-data") or "boundary=" not in lowered:
        raise VoiceRuntimeError(
            "invalid_request",
            400,
            "Content-Type must be multipart/form-data with a boundary",
        )

    raw_message = (
        b"Content-Type: "
        + content_type.encode("latin-1", errors="ignore")
        + b"\r\nMIME-Version: 1.0\r\n\r\n"
        + body
    )
    msg = BytesParser(policy=email_default_policy).parsebytes(raw_message)
    if not msg.is_multipart():
        raise VoiceRuntimeError("invalid_request", 400, "Malformed multipart payload")

    fields: dict[str, str] = {}
    files: dict[str, bytes] = {}

    for part in msg.iter_parts():
        name = part.get_param("name", header="content-disposition")
        if not name or not isinstance(name, str):
            continue
        payload = part.get_payload(decode=True)
        if payload is None:
            payload = b""
        filename = part.get_filename()
        if filename is not None or name == "file":
            files[name] = payload
        else:
            try:
                fields[name] = payload.decode("utf-8")
            except UnicodeDecodeError as exc:
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Multipart field '{name}' is not valid UTF-8",
                ) from exc

    return fields, files


class VoiceLocalHTTPServer(ThreadingHTTPServer):
    """Threading HTTP server holding shared `ModelManager` and auth configuration."""

    allow_reuse_address = True
    daemon_threads = True

    def __init__(
        self,
        server_address: tuple[str, int],
        manager: ModelManager,
        *,
        auth_token: str | None = None,
    ) -> None:
        self.manager = manager
        self.auth_token = auth_token.strip() if auth_token else ""
        super().__init__(server_address, VoiceLocalRequestHandler)


class VoiceLocalRequestHandler(BaseHTTPRequestHandler):
    """HTTP request handler for voice-local management and inference routes."""

    protocol_version = "HTTP/1.1"
    server: VoiceLocalHTTPServer  # type: ignore[assignment]

    def log_message(self, format: str, *args: Any) -> None:
        # Suppress default BaseHTTPRequestHandler stderr logging to ensure no
        # raw request metadata or query parameters are ever emitted unintentionally.
        del format, args

    def _log_access(self, method: str, path: str, status_code: int, started_at: float) -> None:
        elapsed_ms = int((time.monotonic() - started_at) * 1000)
        logger.info(
            "http_request method=%s path=%s status=%d elapsedMs=%d",
            method,
            path,
            status_code,
            elapsed_ms,
        )

    def _check_auth(self) -> bool:
        expected = self.server.auth_token
        if not expected:
            return True
        auth_header = self.headers.get("Authorization", "")
        if not auth_header.startswith("Bearer "):
            return False
        provided = auth_header[7:]
        return hmac.compare_digest(provided.encode("utf-8"), expected.encode("utf-8"))

    def _send_json(self, status_code: int, payload: dict[str, Any]) -> None:
        encoded = json.dumps(payload, ensure_ascii=False).encode("utf-8")
        self.send_response(status_code)
        self.send_header("Content-Type", "application/json; charset=utf-8")
        self.send_header("Content-Length", str(len(encoded)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(encoded)

    def _send_error_json(self, err: VoiceRuntimeError) -> None:
        self._send_json(
            err.status_code,
            {
                "code": err.code,
                "message": err.message,
                "retryable": err.retryable,
            },
        )

    def _read_body(self, max_bytes: int) -> bytes:
        raw_len = self.headers.get("Content-Length")
        if raw_len is None:
            raise VoiceRuntimeError("invalid_request", 400, "Content-Length header is required")
        try:
            length = int(raw_len)
        except ValueError as exc:
            raise VoiceRuntimeError("invalid_request", 400, "Invalid Content-Length header") from exc
        if length < 0 or length > max_bytes:
            raise VoiceRuntimeError(
                "invalid_request",
                413 if length > max_bytes else 400,
                f"Request payload exceeds maximum allowed size ({max_bytes} bytes)",
            )
        if length == 0:
            return b""
        data = self.rfile.read(length)
        if len(data) != length:
            raise VoiceRuntimeError("invalid_request", 400, "Incomplete request body")
        return data

    def _read_json_body(self, max_bytes: int = MAX_JSON_BODY_BYTES) -> dict[str, Any]:
        raw = self._read_body(max_bytes)
        if not raw:
            raise VoiceRuntimeError("invalid_json", 400, "Request body must be a JSON object")
        try:
            parsed = json.loads(raw.decode("utf-8"))
        except Exception as exc:
            raise VoiceRuntimeError("invalid_json", 400, "Malformed JSON request body") from exc
        if not isinstance(parsed, dict):
            raise VoiceRuntimeError("invalid_request", 400, "JSON body must be an object")
        return parsed

    def do_GET(self) -> None:
        started_at = time.monotonic()
        path = urlsplit(self.path).path
        status = HTTPStatus.OK
        try:
            if path == "/health":
                self._send_json(200, self.server.manager.get_health())
                status = 200
                return

            if not self._check_auth():
                self._send_error_json(
                    VoiceRuntimeError("unauthorized", 401, "Missing or invalid bearer token")
                )
                status = 401
                return

            if path == "/models":
                self._send_json(200, self.server.manager.get_models_view())
                status = 200
                return

            self._send_error_json(VoiceRuntimeError("not_found", 404, "Route not found"))
            status = 404
        except VoiceRuntimeError as exc:
            self._send_error_json(exc)
            status = exc.status_code
        except Exception as exc:
            logger.error("unhandled_get_error path=%s errorType=%s", path, type(exc).__name__)
            self._send_error_json(
                VoiceRuntimeError("internal_error", 500, "Internal server error", retryable=True)
            )
            status = 500
        finally:
            self._log_access("GET", path, int(status), started_at)

    def do_POST(self) -> None:
        started_at = time.monotonic()
        path = urlsplit(self.path).path
        status = HTTPStatus.OK
        try:
            if not self._check_auth():
                self._send_error_json(
                    VoiceRuntimeError("unauthorized", 401, "Missing or invalid bearer token")
                )
                status = 401
                return

            if path == "/models/actions":
                status = self._handle_model_action()
                return

            if path == "/retention":
                status = self._handle_set_retention()
                return

            if path == "/leases":
                status = self._handle_lease()
                return

            if path == "/v1/audio/transcriptions":
                status = self._handle_transcriptions()
                return

            if path == "/v1/audio/speech":
                status = self._handle_speech()
                return

            self._send_error_json(VoiceRuntimeError("not_found", 404, "Route not found"))
            status = 404
        except VoiceRuntimeError as exc:
            self._send_error_json(exc)
            status = exc.status_code
        except Exception as exc:
            logger.error("unhandled_post_error path=%s errorType=%s", path, type(exc).__name__)
            self._send_error_json(
                VoiceRuntimeError("internal_error", 500, "Internal server error", retryable=True)
            )
            status = 500
        finally:
            self._log_access("POST", path, int(status), started_at)

    def _handle_model_action(self) -> int:
        payload = self._read_json_body()
        for forbidden in FORBIDDEN_ACTION_KEYS:
            if forbidden in payload:
                raise VoiceRuntimeError(
                    "invalid_request",
                    400,
                    f"Field '{forbidden}' is not permitted; only catalog model IDs are allowed",
                )

        model_id = payload.get("modelId")
        action = payload.get("action")
        retention = payload.get("retention")

        if not isinstance(model_id, str) or not model_id.strip():
            raise VoiceRuntimeError("invalid_request", 400, "modelId must be a non-empty string")
        if not isinstance(action, str) or not action.strip():
            raise VoiceRuntimeError("invalid_request", 400, "action must be a non-empty string")
        if retention is not None and not isinstance(retention, str):
            raise VoiceRuntimeError("invalid_request", 400, "retention must be a string")

        model_view = self.server.manager.perform_action(
            model_id.strip(),
            action.strip(),
            retention=retention.strip() if isinstance(retention, str) else None,
        )
        response_payload = {
            **model_view,
            "retention": self.server.manager.retention,
            "catalogVersion": self.server.manager.catalog.version,
        }
        self._send_json(202, response_payload)
        return 202

    def _handle_set_retention(self) -> int:
        payload = self._read_json_body()
        retention = payload.get("retention")
        if not isinstance(retention, str) or not retention.strip():
            raise VoiceRuntimeError("invalid_request", 400, "Field 'retention' must be a non-empty string")
        self.server.manager.set_retention(retention.strip())  # type: ignore[arg-type]
        self._send_json(200, {"ok": True, "retention": self.server.manager.retention})
        return 200

    def _handle_lease(self) -> int:
        payload = self._read_json_body()
        model_id = payload.get("modelId")
        action = payload.get("action")
        if not isinstance(model_id, str) or not model_id.strip():
            raise VoiceRuntimeError("invalid_request", 400, "Field 'modelId' must be a non-empty string")
        if action == "acquire":
            self.server.manager.acquire_lease(model_id.strip(), auto_load=True)
            self._send_json(200, {"ok": True, "modelId": model_id.strip(), "action": "acquire"})
            return 200
        if action == "release":
            self.server.manager.release_lease(model_id.strip())
            self._send_json(200, {"ok": True, "modelId": model_id.strip(), "action": "release"})
            return 200
        raise VoiceRuntimeError("invalid_request", 400, "Field 'action' must be 'acquire' or 'release'")

    def _handle_transcriptions(self) -> int:
        content_type = self.headers.get("Content-Type", "")
        raw_body = self._read_body(MAX_TRANSCRIPTION_BODY_BYTES)
        fields, files = parse_multipart_form_data(content_type, raw_body)

        model_id = fields.get("model", "").strip()
        if not model_id:
            raise VoiceRuntimeError("invalid_request", 400, "Multipart field 'model' is required")
        wav_bytes = files.get("file")
        if not wav_bytes:
            raise VoiceRuntimeError("invalid_request", 400, "Multipart field 'file' is required")
        language = fields.get("language")
        if language is not None:
            language = language.strip() or None

        text = self.server.manager.transcribe(model_id, wav_bytes, language)
        self._send_json(200, {"text": text})
        return 200

    def _handle_speech(self) -> int:
        payload = self._read_json_body()
        model_id = payload.get("model")
        text = payload.get("input")
        voice = payload.get("voice")
        response_format = payload.get("response_format", "pcm")

        if not isinstance(model_id, str) or not model_id.strip():
            raise VoiceRuntimeError("invalid_request", 400, "Field 'model' must be a non-empty string")
        if not isinstance(text, str) or not text.strip():
            raise VoiceRuntimeError("invalid_request", 400, "Field 'input' must be a non-empty string")
        if len(text) > MAX_SPEECH_INPUT_CHARS:
            raise VoiceRuntimeError(
                "invalid_request",
                400,
                f"Field 'input' exceeds maximum length ({MAX_SPEECH_INPUT_CHARS} chars)",
            )
        if voice is not None and not isinstance(voice, str):
            raise VoiceRuntimeError("invalid_request", 400, "Field 'voice' must be a string")
        if not isinstance(response_format, str) or response_format not in ("pcm", "wav"):
            raise VoiceRuntimeError(
                "voice_format_unsupported",
                400,
                "Supported response_format values are pcm and wav",
            )

        chunks = self.server.manager.synthesize(
            model_id.strip(),
            text,
            voice.strip() if isinstance(voice, str) else None,
            response_format,  # type: ignore[arg-type]
        )
        audio_bytes = b"".join(chunks)

        self.send_response(200)
        if response_format == "wav":
            self.send_header("Content-Type", "audio/wav")
        else:
            self.send_header("Content-Type", "audio/pcm")
            self.send_header("X-Audio-Sample-Rate", str(TARGET_TTS_SAMPLE_RATE))
            self.send_header("X-Audio-Channels", "1")
            self.send_header("X-Audio-Format", "s16le")
        self.send_header("Content-Length", str(len(audio_bytes)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        self.wfile.write(audio_bytes)
        return 200


def create_server(
    *,
    host: str = "0.0.0.0",
    port: int = 8795,
    manager: ModelManager | None = None,
    models_dir: str = "/models",
    auth_token: str | None = None,
    retention: RetentionPolicy = DEFAULT_RETENTION,
) -> VoiceLocalHTTPServer:
    """Create a configured `VoiceLocalHTTPServer` instance."""
    resolved_manager = manager or ModelManager(models_dir=models_dir, retention=retention)
    return VoiceLocalHTTPServer((host, port), resolved_manager, auth_token=auth_token)


def main() -> None:
    logging.basicConfig(
        level=os.environ.get("VOICE_LOCAL_LOG_LEVEL", "INFO").upper(),
        format="%(asctime)s %(levelname)s %(name)s %(message)s",
        stream=sys.stdout,
    )

    host = os.environ.get("VOICE_LOCAL_HOST", "0.0.0.0")
    port = int(os.environ.get("VOICE_LOCAL_PORT", "8795"))
    models_dir = os.environ.get("VOICE_LOCAL_MODELS_DIR", "/models")
    auth_token = os.environ.get("VOICE_LOCAL_TOKEN", "")
    raw_retention = os.environ.get("VOICE_LOCAL_RETENTION", DEFAULT_RETENTION).strip()
    retention: RetentionPolicy = (
        raw_retention if raw_retention in VALID_RETENTIONS else DEFAULT_RETENTION  # type: ignore[assignment]
    )

    server = create_server(
        host=host,
        port=port,
        models_dir=models_dir,
        auth_token=auth_token,
        retention=retention,
    )

    def _handle_signal(signum: int, _frame: Any) -> None:
        logger.info("shutdown_signal received=%d", signum)
        # Shutdown HTTP server from a helper thread to avoid deadlocking serve_forever().
        import threading

        threading.Thread(target=server.shutdown, daemon=True).start()

    signal.signal(signal.SIGTERM, _handle_signal)
    signal.signal(signal.SIGINT, _handle_signal)

    logger.info(
        "voice_local_started host=%s port=%d modelsDir=%s retention=%s authEnabled=%s",
        host,
        port,
        models_dir,
        retention,
        bool(auth_token.strip()),
    )
    try:
        server.serve_forever(poll_interval=0.5)
    finally:
        server.server_close()
        server.manager.shutdown()
        logger.info("voice_local_stopped")


if __name__ == "__main__":
    main()
