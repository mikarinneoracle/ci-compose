#!/usr/bin/env bash
set -euo pipefail
# Builds/pushes new immutable release tags only; never updates latest or an existing tag.
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
source_root=${SIDECAR_SOURCE_ROOT:-"$(dirname "$repo_dir")/stack-manager"}
version=${1:-2.0.2}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ ]] || { echo 'Invalid version' >&2; exit 2; }
publish=${2:-}
[[ -z "$publish" || "$publish" == --publish ]] || { echo 'Use [version] [--publish]' >&2; exit 2; }
for kind in os log vault adbwallet autoscaler; do
  context="$source_root/ci-sidecar-$kind"
  if [[ "$kind" == autoscaler ]]; then context="$repo_dir"; fi
  echo "linux/amd64,linux/arm64 mikarinneoracle/ci-sidecar-$kind:$version from $context"
  [[ -f "$context/$(if [[ "$kind" == autoscaler ]]; then echo Dockerfile.autoscaler; else echo Dockerfile; fi)" ]] || { echo "Missing build context: $context" >&2; exit 1; }
done
[[ "$publish" == --publish ]] || { echo 'Preview only. Add --publish to build and push the five release tags.'; exit 0; }
# Fail rather than overwriting a published release. Non-not-found errors also fail.
for kind in os log vault adbwallet autoscaler; do
  image="mikarinneoracle/ci-sidecar-$kind:$version"
  inspect_error=$(mktemp)
  if docker manifest inspect "$image" >/dev/null 2>"$inspect_error"; then
    rm -f "$inspect_error"; echo "Release already exists: $image" >&2; exit 1
  fi
  if ! grep -Eqi 'manifest unknown|no such manifest|manifest.*not found' "$inspect_error"; then
    cat "$inspect_error" >&2; rm -f "$inspect_error"; exit 1
  fi
  rm -f "$inspect_error"
done
for kind in os log vault adbwallet autoscaler; do
  context="$source_root/ci-sidecar-$kind"; dockerfile=Dockerfile
  if [[ "$kind" == autoscaler ]]; then context="$repo_dir"; dockerfile=Dockerfile.autoscaler; fi
  docker buildx build --platform linux/amd64,linux/arm64 --file "$context/$dockerfile" \
    --tag "mikarinneoracle/ci-sidecar-$kind:$version" --push "$context"
done
