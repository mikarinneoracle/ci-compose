#!/usr/bin/env bash
set -euo pipefail
# Run from this repository. Requires an authenticated Docker Hub session and a multi-arch buildx builder.
version=${1:-0.1.0}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ ]] || { echo 'Supply a version tag, e.g. 0.1.0' >&2; exit 2; }
cd "$(dirname "$0")/.."
docker buildx build --platform linux/amd64,linux/arm64 \
  -f Dockerfile.autoscaler -t "mikarinneoracle/ci-sidecar-autoscaler:${version}" --push .
