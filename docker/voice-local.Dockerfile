# Optional local voice inference & model management service (CPU-only).
# Does NOT bundle any model weights; models are stored in the /models volume.
FROM python:3.12.8-slim

ENV PYTHONDONTWRITEBYTECODE=1 \
    PYTHONUNBUFFERED=1 \
    PIP_NO_CACHE_DIR=1 \
    VOICE_LOCAL_HOST=0.0.0.0 \
    VOICE_LOCAL_PORT=8795 \
    VOICE_LOCAL_MODELS_DIR=/models

WORKDIR /app

# Install minimal runtime shared libraries needed by ONNX Runtime CPU wheels.
RUN apt-get update && \
    apt-get install -y --no-install-recommends ca-certificates libgomp1 && \
    rm -rf /var/lib/apt/lists/*

COPY docker/voice-local/requirements.txt /app/requirements.txt
RUN pip install --no-cache-dir --only-binary=:all: -r /app/requirements.txt

COPY docker/voice-local/__init__.py \
     docker/voice-local/catalog.py \
     docker/voice-local/runtime.py \
     docker/voice-local/manager.py \
     docker/voice-local/server.py \
     /app/

RUN groupadd --gid 1000 voice && \
    useradd --uid 1000 --gid 1000 --create-home --shell /usr/sbin/nologin voice && \
    mkdir -p /models && \
    chown -R 1000:1000 /app /models

USER 1000:1000

# Internal container port only; never published to host ports in docker-compose.yml.
EXPOSE 8795

HEALTHCHECK --interval=5s --timeout=3s --start-period=5s --retries=12 \
  CMD ["python3", "-c", "import urllib.request, sys; r = urllib.request.urlopen('http://127.0.0.1:8795/health', timeout=2); sys.exit(0 if r.status == 200 else 1)"]

CMD ["python3", "/app/server.py"]
