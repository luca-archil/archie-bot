#!/usr/bin/env bash
# Download public images before the image check builds and starts anything: pull-images.sh public.ecr.aws/docker/library/<name>:<tag> …
# Amazon's public registry at times refuses GitHub's machines ("toomanyrequests: Data limit exceeded"). Each image is tried there three
# times, then taken from Docker Hub, whose copy it is: by the fingerprint Amazon's registry names for that tag at this moment, which
# docker checks against what it downloads. So it is the same image or none: without a fingerprint, or without that image, this fails.
set -euo pipefail
from=public.ecr.aws/docker/library/
wait=${PULL_WAIT_SECONDS:-10}

try() { # three times, a little longer apart each time
  local n
  for n in 1 2 3; do
    if "$@"; then return 0; fi
    [ "$n" = 3 ] || sleep $((wait * n))
  done
  return 1
}

fingerprint() { # name tag: asks for the headers only, which isn't a download
  local token digest
  token=$(curl -fsS -m 20 "https://public.ecr.aws/token/?scope=repository:docker/library/$1:pull" | sed -n 's/.*"token" *: *"\([^"]*\)".*/\1/p') || return 1
  digest=$(curl -fsSI -m 20 -H "Authorization: Bearer $token" \
    -H 'Accept: application/vnd.oci.image.index.v1+json, application/vnd.docker.distribution.manifest.list.v2+json' \
    "https://public.ecr.aws/v2/docker/library/$1/manifests/$2" | tr -d '\r' | sed -n 's/^docker-content-digest: *//Ip') || return 1 # an answer that isn't a yes names nothing
  [[ "$digest" =~ ^sha256:[0-9a-f]{64}$ ]] || return 1
  printf '%s' "$digest"
}

for image in "$@"; do
  [[ "$image" =~ ^"$from"([a-z0-9-]+):([A-Za-z0-9._-]+)$ ]] || { echo "Not one of the images this downloads: $image" >&2; exit 1; }
  name=${BASH_REMATCH[1]} tag=${BASH_REMATCH[2]}
  if try docker pull -q "$image"; then continue; fi
  digest=$(try fingerprint "$name" "$tag") || { echo "No fingerprint for $image, so nothing else can stand in for it" >&2; exit 1; }
  same="docker.io/library/$name@$digest"
  try docker pull -q "$same" || { echo "Docker Hub doesn't give $same either" >&2; exit 1; }
  docker tag "$same" "$image"
  echo "$image was taken from Docker Hub: $digest"
done
