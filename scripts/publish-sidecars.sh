#!/usr/bin/env bash
set -euo pipefail
# Builds/pushes new immutable release tags only; never updates latest or an existing tag.
repo_dir=$(cd "$(dirname "$0")/.." && pwd)
source_root=${SIDECAR_SOURCE_ROOT:-"$repo_dir/sidecars"}
version=${1:-2.0.3}
[[ "$version" =~ ^[0-9]+\.[0-9]+\.[0-9]+([.-][a-zA-Z0-9.-]+)?$ ]] || { echo 'Invalid version' >&2; exit 2; }
publish=${2:-}
[[ -z "$publish" || "$publish" == --publish || "$publish" == --local ]] || { echo 'Use [version] [--local|--publish]' >&2; exit 2; }
for kind in os log vault adbwallet autoscaler; do
  context="$source_root"
  if [[ "$kind" == autoscaler ]]; then context="$repo_dir"; fi
  if [[ "$kind" == autoscaler ]]; then package="$repo_dir/server/autoscaling"; else package="$context/$kind"; fi
  [[ "$(node -p 'require(process.argv[1]).version' "$package/package.json")" == "$version" ]] || { echo "Unexpected package version for $kind" >&2; exit 1; }
  echo "linux/amd64,linux/arm64 mikarinneoracle/ci-sidecar-$kind:$version from $context"
  [[ -f "$context/$(if [[ "$kind" == autoscaler ]]; then echo Dockerfile.autoscaler; else echo Dockerfile; fi)" ]] || { echo "Missing build context: $context" >&2; exit 1; }
done
[[ -n "$publish" ]] || { echo 'Preview only. Use --local for image tests or --publish to push.'; exit 0; }
if [[ "$publish" == --publish ]]; then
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
fi
for kind in os log vault adbwallet autoscaler; do
  context="$source_root"; dockerfile=Dockerfile
  if [[ "$kind" == autoscaler ]]; then context="$repo_dir"; dockerfile=Dockerfile.autoscaler; fi
  args=(--pull)
  if [[ "$kind" != autoscaler ]]; then args+=(--build-arg "KIND=$kind"); fi
  # The PHP demo writes 0640 logs with Debian www-data group ownership.
  if [[ "$kind" == log ]]; then args+=(--build-arg SIDECAR_GID=33); fi
  image="mikarinneoracle/ci-sidecar-$kind:$version"
  args+=(--file "$context/$dockerfile")
  if [[ "$publish" == --local ]]; then
    docker buildx build "${args[@]}" --platform linux/arm64 --tag "$image" --load "$context"
    docker buildx build "${args[@]}" --platform linux/amd64 --tag "$image-amd64" --load "$context"
  else
    docker buildx build "${args[@]}" --platform linux/amd64,linux/arm64 --tag "$image" --push "$context"
  fi
done
