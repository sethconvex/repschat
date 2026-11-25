#!/bin/zsh
# Cuts an App Store app preview from a simulator recording: 886x1920 (the 6.9" iPhone size),
# 30 fps H.264 with stereo AAC, at most 30 s. Usage: AppStore/preview-cut.sh in.mp4 out.mp4 START END
# where START and END are seconds into in.mp4. Pass several START END pairs to join clips.
set -e
IN=${1:?in.mp4}; OUT=${2:?out.mp4}; shift 2
(( $# >= 2 && $# % 2 == 0 )) || { echo "give START END pairs"; exit 1 }
FILTER=""; N=0; TOTAL=0
while (( $# )); do
  FILTER+="[0:v]trim=$1:$2,setpts=PTS-STARTPTS,scale=886:1920:force_original_aspect_ratio=increase,crop=886:1920,fps=30,setsar=1[v$N];"
  FILTER+="[0:a]atrim=$1:$2,asetpts=PTS-STARTPTS,aformat=channel_layouts=stereo:sample_rates=48000[a$N];"
  TOTAL=$(( TOTAL + $2 - $1 )); N=$((N+1)); shift 2
done
(( TOTAL <= 30 )) || { echo "clips add up to ${TOTAL}s; App Store previews are 15-30 s"; exit 1 }
for i in $(seq 0 $((N-1))); do FILTER+="[v$i][a$i]"; done
FILTER+="concat=n=$N:v=1:a=1[v][a]"
ffmpeg -y -hide_banner -loglevel error -i "$IN" -filter_complex "$FILTER" -map "[v]" -map "[a]" \
  -c:v libx264 -profile:v high -pix_fmt yuv420p -b:v 10M -c:a aac -b:a 256k -ar 48000 -t $TOTAL "$OUT"
echo "wrote $OUT (${TOTAL}s)"
