#!/bin/sh
# bubblewrap and socat for bot-check.js, on a Debian or Ubuntu machine without root (docs/operator-runbook.md, "The daily release").
#   sh deploy/bot-check-tools.sh DIR      DIR: a new folder. Then put DIR/bin first in PATH.
# From the machine's own package sources, with apt's own check of their signatures. Nothing is installed: it all stays in DIR.
# Some images make apt clean its own cache afterwards: without root it then says "Permission denied" for that, which changes nothing here.
set -eu
[ $# = 1 ] || { echo 'Use: bot-check-tools.sh DIR (a new folder)' >&2; exit 2; }
mkdir "$1"
cd "$1"
dir=$(pwd -P)
mkdir -p bin packages lists/partial cache/archives/partial
apt() { apt-get -qq -o Dir::State::lists="$dir/lists" -o Dir::Cache="$dir/cache" -o Debug::NoLocking=1 "$@"; }
apt update
(cd packages && apt download bubblewrap socat libwrap0)
for package in packages/*.deb; do dpkg-deb -x "$package" root; done
libs=$(find "$dir/root" -name 'libwrap.so.0' -exec dirname {} \; | head -n 1)
for name in bwrap socat; do
  printf '#!/bin/sh\nLD_LIBRARY_PATH="%s" exec "%s" "$@"\n' "$libs" "$dir/root/usr/bin/$name" > "bin/$name"
  chmod 755 "bin/$name"
done
"$dir/bin/bwrap" --version
"$dir/bin/socat" -V | sed -n 2p
