#!/usr/bin/env bash
# Side-by-side contact sheet of captures, top-aligned on a neutral ground: sheet.sh OUT.png HEIGHT a.png b.png ...
set -euo pipefail
out=$1; height=$2; shift 2
inputs=(); filters=""; labels=""
for i in $(seq 0 $(($# - 1))); do
  inputs+=(-i "${@:$((i + 1)):1}")
  filters+="[$i:v]scale=-2:'min(ih,$height)',pad=iw+24:$height:12:0:color=0x8a8f8a[v$i];"
  labels+="[v$i]"
done
ffmpeg -loglevel error -y "${inputs[@]}" -filter_complex "${filters}${labels}hstack=inputs=$#" "$out"
