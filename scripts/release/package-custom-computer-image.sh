#!/usr/bin/env bash
set -euo pipefail

usage() {
  cat <<'USAGE'
Usage: bash scripts/release/package-custom-computer-image.sh [options]

Required:
  --image <local-tag>              Local Docker image tag to validate and export
  --profile <slug>                 Image profile slug (e.g. dev-computer, finance-computer)
  --version <semver>               Semantic version for this custom image (e.g. 1.0.0)
  --out <dir>                      Output directory for archives, checksums, and manifests

Optional delivery modes:
  --base-layers <base-layers.json> Export an OCI delta archive omitting parent layers already in Hub Registry
  --push-registry <host[:port]>    Push directly to Hub companion OCI Registry and record immutable digest
  --smoke-timeout <seconds>        Health check wait timeout in seconds (default: 30)
  --help                           Show this help
USAGE
}

image=""
profile=""
version=""
out_dir=""
base_layers_file=""
push_registry=""
smoke_timeout=30

while (($#)); do
  case "$1" in
    --image) image="${2:-}"; shift 2 ;;
    --profile) profile="${2:-}"; shift 2 ;;
    --version) version="${2:-}"; shift 2 ;;
    --out) out_dir="${2:-}"; shift 2 ;;
    --base-layers) base_layers_file="${2:-}"; shift 2 ;;
    --push-registry) push_registry="${2:-}"; shift 2 ;;
    --smoke-timeout) smoke_timeout="${2:-30}"; shift 2 ;;
    --help|-h) usage; exit 0 ;;
    *) echo "Unknown option: $1" >&2; usage >&2; exit 2 ;;
  esac
done

if [[ -z "$image" || -z "$profile" || -z "$version" || -z "$out_dir" ]]; then
  echo "ERROR: --image, --profile, --version, and --out are required." >&2
  usage >&2
  exit 2
fi

if [[ ! "$profile" =~ ^[a-z0-9][a-z0-9._-]{0,63}$ ]]; then
  echo "ERROR: --profile must match ^[a-z0-9][a-z0-9._-]{0,63}$" >&2
  exit 2
fi

if [[ ! "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([+-][A-Za-z0-9.-]+)?$ ]]; then
  echo "ERROR: --version must be a valid semver string (got: $version)" >&2
  exit 2
fi

if [[ -n "$base_layers_file" && ! -f "$base_layers_file" ]]; then
  echo "ERROR: --base-layers file not found: $base_layers_file" >&2
  exit 2
fi

command -v docker >/dev/null || { echo "ERROR: docker CLI is required." >&2; exit 1; }
command -v python3 >/dev/null || { echo "ERROR: python3 is required." >&2; exit 1; }

docker image inspect "$image" >/dev/null 2>&1 || {
  echo "ERROR: Docker image not found locally: $image" >&2
  exit 1
}

mkdir -p "$out_dir"
work_dir=$(mktemp -d "${TMPDIR:-/tmp}/outcomego-custom-image.XXXXXX")
smoke_cid=""

cleanup() {
  if [[ -n "$smoke_cid" ]]; then
    docker rm -f "$smoke_cid" >/dev/null 2>&1 || true
  fi
  rm -rf "$work_dir"
}
trap cleanup EXIT

echo "[1/3] Validating static OutcomeGo computer baseline constraints on ${image}..."

base_version=$(docker image inspect --format '{{ index .Config.Labels "org.outcomego.computer.base-version" }}' "$image" 2>/dev/null || true)
if [[ -z "$base_version" || "$base_version" == "<no value>" ]]; then
  echo "ERROR: Missing required label org.outcomego.computer.base-version on $image" >&2
  exit 1
fi

static_out=$(docker run --rm --entrypoint /bin/sh "$image" -c '
set -eu
test -f /app/apps/computer/dist/main.js || { echo "MISSING:/app/apps/computer/dist/main.js" >&2; exit 11; }
test -x /usr/lib/outcomego/bin/outcomego-computer-entrypoint || { echo "MISSING:/usr/lib/outcomego/bin/outcomego-computer-entrypoint" >&2; exit 12; }
test -s /usr/share/outcomego/apt-baseline || { echo "MISSING:/usr/share/outcomego/apt-baseline" >&2; exit 13; }
test -s /usr/lib/outcomego/build-id || { echo "MISSING:/usr/lib/outcomego/build-id" >&2; exit 14; }
bad_files=$(find /usr/local -mindepth 1 ! -type d ! -path /usr/local/man 2>/dev/null || true)
if [ -n "$bad_files" ]; then
  echo "FORBIDDEN_USR_LOCAL:$bad_files" >&2
  exit 15
fi
cat /usr/lib/outcomego/build-id
')
build_id=$(printf '%s' "$static_out" | tr -d '[:space:]')
if [[ -z "$build_id" ]]; then
  echo "ERROR: /usr/lib/outcomego/build-id is empty." >&2
  exit 1
fi
echo "  Static checks passed (baseVersion=${base_version}, buildId=${build_id})."

echo "[2/3] Running temporary container /health smoke test..."
smoke_cid=$(docker run -d -P \
  -e OUTCOMEGO_CONTROL_TOKEN="smoke-check-token" \
  -e OUTCOMEGO_COMPUTER_NETWORK="0" \
  "$image")

host_port=""
for _ in $(seq 1 "$smoke_timeout"); do
  if [[ -z "$host_port" ]]; then
    host_port=$(docker port "$smoke_cid" 8790/tcp 2>/dev/null | head -n 1 | awk -F: '{print $NF}' || true)
  fi
  if [[ -n "$host_port" ]]; then
    if curl -fsS --max-time 2 "http://127.0.0.1:${host_port}/health" >/dev/null 2>&1; then
      echo "  Smoke test passed: GET http://127.0.0.1:${host_port}/health returned 200."
      break
    fi
  fi
  running=$(docker inspect --format '{{.State.Running}}' "$smoke_cid" 2>/dev/null || echo "false")
  if [[ "$running" != "true" ]]; then
    echo "ERROR: Smoke container exited prematurely. Logs:" >&2
    docker logs "$smoke_cid" >&2 || true
    exit 1
  fi
  sleep 1
done

if [[ -z "$host_port" ]] || ! curl -fsS --max-time 2 "http://127.0.0.1:${host_port}/health" >/dev/null 2>&1; then
  echo "ERROR: Smoke container did not become healthy on /health within ${smoke_timeout}s." >&2
  docker logs "$smoke_cid" >&2 || true
  exit 1
fi

docker rm -f "$smoke_cid" >/dev/null 2>&1 || true
smoke_cid=""

if [[ -n "$push_registry" ]]; then
  echo "[3/3] Pushing validated image directly to companion Registry ${push_registry}..."
  target_ref="${push_registry%/}/${profile}:${version}"
  docker tag "$image" "$target_ref"
  docker push "$target_ref"
  pushed_digest=$(docker image inspect --format '{{index .RepoDigests 0}}' "$target_ref" 2>/dev/null | awk -F@ '{print $2}' || true)
  manifest_path="${out_dir}/${profile}-${version}-registry.manifest.json"
  python3 - "$manifest_path" "$profile" "$version" "$base_version" "$build_id" "$target_ref" "$pushed_digest" <<'PY'
import json, sys
out, profile, version, base_ver, build_id, ref, digest = sys.argv[1:]
with open(out, "w", encoding="utf-8") as f:
    json.dump({
        "format": "REGISTRY_REF",
        "profile": profile,
        "version": version,
        "baseVersion": base_ver,
        "buildId": build_id,
        "imageRef": ref,
        "imageDigest": digest or None,
    }, f, indent=2)
    f.write("\n")
PY
  echo "  Pushed ${target_ref} (digest=${pushed_digest:-unknown}); manifest written to ${manifest_path}"
  exit 0
fi

echo "[3/3] Exporting canonical OCI archive..."
docker_tar="${work_dir}/docker-save.tar"
docker save -o "$docker_tar" "$image"

python3 - "$docker_tar" "$work_dir" "$out_dir" "$profile" "$version" "$base_version" "$build_id" "$base_layers_file" <<'PY'
import gzip
import hashlib
import json
import os
import shutil
import sys
import tarfile

docker_tar, work_dir, out_dir, profile, version, base_version, build_id, base_layers_file = sys.argv[1:]

known_layers = set()
is_delta = False
if base_layers_file:
    is_delta = True
    with open(base_layers_file, "r", encoding="utf-8") as f:
        raw_base = json.load(f)
    if isinstance(raw_base, list):
        known_layers = {str(x) for x in raw_base if isinstance(x, str)}
    elif isinstance(raw_base, dict):
        known_layers = {
            str(x)
            for x in raw_base.get("layerDigests", [])
            if isinstance(x, str)
        }

extract_dir = os.path.join(work_dir, "extracted")
oci_dir = os.path.join(work_dir, "oci")
blobs_dir = os.path.join(oci_dir, "blobs", "sha256")
os.makedirs(extract_dir, exist_ok=True)
os.makedirs(blobs_dir, exist_ok=True)

with tarfile.open(docker_tar, "r:*") as tf:
    tf.extractall(extract_dir)

def sha256_file(path):
    h = hashlib.sha256()
    size = 0
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
            size += len(chunk)
    return f"sha256:{h.hexdigest()}", size

def sha256_bytes(data):
    return f"sha256:{hashlib.sha256(data).hexdigest()}"

with open(os.path.join(extract_dir, "manifest.json"), "r", encoding="utf-8") as f:
    docker_manifest = json.load(f)[0]

config_src = os.path.join(extract_dir, docker_manifest["Config"])
with open(config_src, "rb") as f:
    config_bytes = f.read()
config_digest = sha256_bytes(config_bytes)
with open(os.path.join(blobs_dir, config_digest.split(":", 1)[1]), "wb") as f:
    f.write(config_bytes)

layer_descriptors = []
all_layer_digests = []
included_layer_digests = []
required_parent_layer_digests = []

for rel_layer in docker_manifest.get("Layers", []):
    src_layer = os.path.join(extract_dir, rel_layer)
    # Canonicalize each layer as deterministic gzip-compressed blob for compact OCI storage.
    gz_tmp = os.path.join(work_dir, f"layer-{len(all_layer_digests)}.tar.gz")
    with open(src_layer, "rb") as fin:
        magic = fin.read(2)
    if magic == b"\x1f\x8b":
        shutil.copyfile(src_layer, gz_tmp)
    else:
        with open(src_layer, "rb") as fin, open(gz_tmp, "wb") as fout:
            with gzip.GzipFile(filename="", mode="wb", fileobj=fout, mtime=0) as gz:
                shutil.copyfileobj(fin, gz)
    digest, size = sha256_file(gz_tmp)
    # Also check raw uncompressed digest in case base-layers.json lists Docker diff_id or compressed digest.
    raw_digest, _ = sha256_file(src_layer)
    effective_digest = raw_digest if raw_digest in known_layers else digest
    all_layer_digests.append(effective_digest)
    layer_descriptors.append({
        "mediaType": "application/vnd.oci.image.layer.v1.tar+gzip",
        "digest": effective_digest,
        "size": size,
    })
    if is_delta and effective_digest in known_layers:
        required_parent_layer_digests.append(effective_digest)
        os.remove(gz_tmp)
    else:
        included_layer_digests.append(effective_digest)
        shutil.move(gz_tmp, os.path.join(blobs_dir, effective_digest.split(":", 1)[1]))

image_manifest = {
    "schemaVersion": 2,
    "mediaType": "application/vnd.oci.image.manifest.v1+json",
    "config": {
        "mediaType": "application/vnd.oci.image.config.v1+json",
        "digest": config_digest,
        "size": len(config_bytes),
    },
    "layers": layer_descriptors,
    "annotations": {
        "org.outcomego.computer.base-version": base_version,
        "org.outcomego.computer.profile": profile,
        "org.outcomego.computer.custom-version": version,
        "org.outcomego.computer.build-id": build_id,
    },
}
manifest_bytes = json.dumps(image_manifest, sort_keys=True, separators=(",", ":")).encode("utf-8")
manifest_digest = sha256_bytes(manifest_bytes)
with open(os.path.join(blobs_dir, manifest_digest.split(":", 1)[1]), "wb") as f:
    f.write(manifest_bytes)

index_doc = {
    "schemaVersion": 2,
    "manifests": [
        {
            "mediaType": "application/vnd.oci.image.manifest.v1+json",
            "digest": manifest_digest,
            "size": len(manifest_bytes),
            "annotations": {
                "org.opencontainers.image.ref.name": f"{profile}:{version}",
            },
        }
    ],
}
with open(os.path.join(oci_dir, "index.json"), "w", encoding="utf-8") as f:
    json.dump(index_doc, f, indent=2)
with open(os.path.join(oci_dir, "oci-layout"), "w", encoding="utf-8") as f:
    json.dump({"imageLayoutVersion": "1.0.0"}, f)

suffix = "-delta" if is_delta else ""
archive_name = f"{profile}-{version}{suffix}.tar.gz"
archive_path = os.path.join(out_dir, archive_name)
with tarfile.open(archive_path, "w:gz") as out_tf:
    for root, _, files in sorted(os.walk(oci_dir)):
        for fname in sorted(files):
            full = os.path.join(root, fname)
            arcname = os.path.relpath(full, oci_dir)
            out_tf.add(full, arcname=arcname)

archive_digest_full, archive_size = sha256_file(archive_path)
archive_sha256 = archive_digest_full.split(":", 1)[1]

sha_path = f"{archive_path}.sha256"
with open(sha_path, "w", encoding="utf-8") as f:
    f.write(f"{archive_sha256}  {archive_name}\n")

meta_path = os.path.join(out_dir, f"{profile}-{version}{suffix}.manifest.json")
meta = {
    "format": "OCI_DELTA_ARCHIVE" if is_delta else "OCI_FULL_ARCHIVE",
    "profile": profile,
    "version": version,
    "baseVersion": base_version,
    "buildId": build_id,
    "imageDigest": manifest_digest,
    "layerDigests": all_layer_digests,
    "requiredParentLayerDigests": required_parent_layer_digests,
    "includedLayerDigests": included_layer_digests,
    "archiveFile": archive_name,
    "archiveSha256": archive_sha256,
    "archiveSizeBytes": archive_size,
}
with open(meta_path, "w", encoding="utf-8") as f:
    json.dump(meta, f, indent=2)
    f.write("\n")

print(f"  Exported {archive_path} ({archive_size} bytes, sha256={archive_sha256})")
print(f"  Manifest: {meta_path}")
if is_delta:
    print(f"  Delta summary: omitted {len(required_parent_layer_digests)} parent layer(s), included {len(included_layer_digests)} new layer(s)")
PY
