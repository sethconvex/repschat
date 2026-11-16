#!/bin/sh
# Checks the pose and rep math (ios/Coach/PoseMath.swift, RepMath.swift) on the Mac, no camera needed.
set -e
here=$(cd "$(dirname "$0")" && pwd)
out=$(mktemp -d)
swiftc -O "$here/../Coach/PoseMath.swift" "$here/../Coach/RepMath.swift" "$here/../Coach/BodyMotion.swift" "$here/repchecks.swift" "$here/motionchecks.swift" "$here/main.swift" -o "$out/posechecks"
"$out/posechecks"
