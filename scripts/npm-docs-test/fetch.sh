#!/usr/bin/env bash
# Unpack the published convex docs and the component READMEs into
# <dir>/node_modules. Nothing is installed or executed.
set -euo pipefail
here="$(cd "$(dirname "$0")" && pwd)"
dest="$1"
mkdir -p "$dest/node_modules/convex" "$dest/tarballs"
cd "$dest/tarballs"
npm pack --ignore-scripts --silent convex@1.52.0 >/dev/null
echo "4167656d8e0d45992648a35e9086e7cab93e566a3598a1a8b3659151132389fb  convex-1.52.0.tgz" | shasum -a 256 -c -
tar -xzf convex-1.52.0.tgz --strip-components=1 -C "$dest/node_modules/convex" package/docs package/package.json
while read -r spec; do
  [ -n "$spec" ] || continue
  name="${spec%@*}"
  file="$(npm pack --ignore-scripts --silent "$spec" | tail -1)"
  mkdir -p "$dest/node_modules/$name"
  tar -xzf "$file" --strip-components=1 -C "$dest/node_modules/$name" package/README.md
done < "$here/readmes.txt"
