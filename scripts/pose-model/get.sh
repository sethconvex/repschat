#!/bin/sh
# Puts the web's pose model (web/src/pose/rtmpose.ts) in web/public/models, where the site serves
# it. It's OpenMMLab's RTMPose-m body7 (Apache-2.0), the same weights as the iPhone's Core ML
# model, as their official ONNX: 54 MB, so it's kept out of git. Run before `npm run build`.
# An fp16 copy (onnxruntime.transformers.float16, keep_io_types) is 27 MB and found the same
# keypoints within 0.7 px on test pictures; it isn't used yet because the build would need Python.
set -e
cd "$(dirname "$0")/../.."
out=web/public/models/rtmpose-m-body7.onnx
sum=5c0a4bf67953e6d2ac43ce15e77dc9d5d354ae18430a47d2c5963a7bc5683e3c
if [ -f "$out" ] && [ "$(shasum -a 256 "$out" | cut -d' ' -f1)" = "$sum" ]; then exit 0; fi
name=rtmpose-m_simcc-body7_pt-body7_420e-256x192-e48f03d0_20230504
tmp=$(mktemp -d)
curl -fsSL -o "$tmp/m.zip" "https://download.openmmlab.com/mmpose/v1/projects/rtmposev1/onnx_sdk/$name.zip"
unzip -q "$tmp/m.zip" -d "$tmp"
mkdir -p web/public/models
cp "$(find "$tmp" -name end2end.onnx | head -1)" "$out"
rm -rf "$tmp"
[ "$(shasum -a 256 "$out" | cut -d' ' -f1)" = "$sum" ] || { echo "pose model checksum mismatch" >&2; rm -f "$out"; exit 1; }
echo "pose model ready: $out"
