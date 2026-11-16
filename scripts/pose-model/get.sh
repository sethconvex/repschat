#!/bin/sh
# The web's pose model (web/src/pose/rtmpose.ts) is OpenMMLab's RTMPose-m body7 (Apache-2.0), the
# same weights as the iPhone's Core ML model, in half precision: 27 MB, kept in git at
# web/public/models/rtmpose-m-body7-fp16.onnx. Its joints are within 0.5 px of the official
# 54 MB float32 ONNX on test pictures. This checks it, or remakes it from the official file:
#   python3 -m venv /tmp/fp16 && /tmp/fp16/bin/pip install onnx==1.16.2 onnxconverter-common==1.14.0 "numpy<2"
#   PY=/tmp/fp16/bin/python sh scripts/pose-model/get.sh
set -e
cd "$(dirname "$0")/../.."
out=web/public/models/rtmpose-m-body7-fp16.onnx
sum=43fddebaac2e3751ac2c195db5262fa533ebb6e175c45440bfbd5251940461a1
if [ -f "$out" ] && [ "$(shasum -a 256 "$out" | cut -d' ' -f1)" = "$sum" ]; then exit 0; fi
[ -n "$PY" ] || { echo "pose model missing or changed: $out (see scripts/pose-model/get.sh to remake it)" >&2; exit 1; }
full=web/public/models/rtmpose-m-body7.onnx
fullsum=5c0a4bf67953e6d2ac43ce15e77dc9d5d354ae18430a47d2c5963a7bc5683e3c
if ! [ -f "$full" ] || [ "$(shasum -a 256 "$full" | cut -d' ' -f1)" != "$fullsum" ]; then
  name=rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504
  tmp=$(mktemp -d)
  curl -fsSL -o "$tmp/m.zip" "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/$name.zip"
  unzip -q "$tmp/m.zip" -d "$tmp"
  cp "$(find "$tmp" -name end2end.onnx | head -1)" "$full"
  rm -rf "$tmp"
  [ "$(shasum -a 256 "$full" | cut -d' ' -f1)" = "$fullsum" ] || { echo "official model checksum mismatch" >&2; rm -f "$full"; exit 1; }
fi
"$PY" -I scripts/pose-model/tofp16.py "$full" "$out" 2>/dev/null
echo "pose model remade: $out (sha256 $(shasum -a 256 "$out" | cut -d' ' -f1); update sum= if the tools changed)"
