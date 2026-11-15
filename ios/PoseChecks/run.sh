#!/bin/sh
# Checks the pose math (ios/Coach/PoseMath.swift) on the Mac, no camera needed.
set -e
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
swiftc -O "$here/../Coach/PoseMath.swift" "$here/main.swift" -o "$out/posechecks"
"$out/posechecks"
