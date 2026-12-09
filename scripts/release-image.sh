#!/usr/bin/env bash
# Build the OpenCodeReviewer image for linux/amd64 and linux/arm64 and push it
# to GHCR as :<version> and :latest. Runs only from a clean tree whose HEAD is
# the v<version> tag, so the image is exactly the released code.
#
# One-time setup on the machine that publishes:
#   gh auth refresh -s write:packages
#   gh auth token | docker login ghcr.io -u <github user> --password-stdin
set -euo pipefail

IMAGE=ghcr.io/abbousaad/opencodereviewer

# Separate assignments, so set -e stops the script outside a git work tree.
root=$(git rev-parse --show-toplevel)
cd "$root"
head=$(git rev-parse HEAD)
status=$(git status --porcelain)
version=$(node -p "require('./package.json').version")
tag="v$version"

# Untracked files count: COPY would put them in the image.
if [ -n "$status" ]; then
  echo "release-image: the working tree must be clean (commit or remove changes and untracked files)." >&2
  exit 1
fi
if [ "$(git rev-parse -q --verify "refs/tags/$tag^{commit}" || true)" != "$head" ]; then
  echo "release-image: HEAD must be the $tag tag (git checkout $tag)." >&2
  exit 1
fi

if ! docker buildx build --platform linux/amd64,linux/arm64 \
  -t "$IMAGE:$version" -t "$IMAGE:latest" --push "$PWD"; then
  echo "release-image: docker buildx failed; nothing was released." >&2
  exit 1
fi
echo "Pushed $IMAGE:$version and $IMAGE:latest"
