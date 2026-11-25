#!/bin/zsh
# Records the App Review video on the simulator, with sound: a fresh install signs up by email,
# runs a workout, and deletes the account. Usage: AppStore/review-video.sh out.mp4
# The audio comes from ScreenCaptureKit (AppStore/audiocap.swift records the simulator's sound;
# simctl's video has none). The Mac needs Screen Recording permission for the terminal.
set -e
OUT=${1:a}; [[ -n $1 ]] || { echo usage: review-video.sh out.mp4; exit 1 }
SIM=7A45BAA9-F1BF-44B8-819E-67EB0C859732
EMAIL="delivered+review$(date +%s)@resend.dev"; CODE=246810
WORK=$(mktemp -d); cd "${0:a:h}/.."
CAP=build/tools/audiocap
[[ -x $CAP ]] || { mkdir -p build/tools && swiftc -O AppStore/audiocap.swift -o $CAP }
xcrun simctl boot $SIM 2>/dev/null || true
# On Xcode 26 and earlier the sound comes out of Simulator.app, which audiocap records; on 27 it
# records the whole Mac, so keep other sound off while this runs.
[[ -d "$(xcode-select -p)/Applications/Simulator.app" ]] && { open "$(xcode-select -p)/Applications/Simulator.app" --args -CurrentDeviceUDID $SIM; sleep 5 } || true
xcrun simctl keychain $SIM reset
xcrun simctl uninstall $SIM com.magicseth.repschat || true
xcodebuild -project Coach.xcodeproj -scheme Coach -destination "id=$SIM" -derivedDataPath build/sim build-for-testing -quiet
# Sets the emailed code to $CODE once it's sent.
( for i in {1..90}; do
    (cd .. && npx convex run devtools:setTestCode "{\"email\":\"$EMAIL\",\"code\":\"$CODE\"}" 2>/dev/null | grep -q true) && break
    sleep 1
  done ) &
WATCH=$!
"$CAP" "$WORK/audio.m4a" > "$WORK/cap.log" 2>&1 &
APID=$!
sleep 1
VSTART=$(perl -MTime::HiRes=time -e 'printf "%.3f", time')
xcrun simctl io $SIM recordVideo --codec=h264 --force "$WORK/video.mp4" 2>/dev/null &
VPID=$!
TEST_RUNNER_REVIEW_EMAIL=$EMAIL TEST_RUNNER_REVIEW_CODE=$CODE xcodebuild -project Coach.xcodeproj -scheme Coach \
  -destination "id=$SIM" -derivedDataPath build/sim test-without-building \
  -only-testing:CoachShots/Shots/testReviewVideo 2>&1 | tee "$WORK/test.log" | grep -E "error|passed|failed" || true
kill -INT $VPID; kill -INT $APID; kill $WATCH 2>/dev/null || true
wait $VPID $APID 2>/dev/null || true
ASTART=$(awk '/FIRST_SAMPLE/{print $2}' "$WORK/cap.log")
[[ -n $ASTART ]] || { echo "no audio recorded:"; cat "$WORK/cap.log"; exit 1 }
# Audio began before the video: drop that much from its start.
OFF=$(perl -e "printf '%.3f', $VSTART - $ASTART")
# xcodebuild prints when the test finished ("Test Suite 'Selected tests' passed at 2026-11-23
# 10:18:37.341"); after that the runner closes the app and the home screen shows, so end there.
TEND=$(grep -o "Selected tests' [a-z]* at .*" "$WORK/test.log" | tail -1 | sed -e "s/.* at //" -e "s/\.$//")
LEN=$(python3 -c "import datetime,sys; print(max(1, datetime.datetime.strptime(sys.argv[1], '%Y-%m-%d %H:%M:%S.%f').timestamp() - float(sys.argv[2])))" "$TEND" "$VSTART")
ffmpeg -y -hide_banner -loglevel error -i "$WORK/video.mp4" -ss "$OFF" -i "$WORK/audio.m4a" \
  -map 0:v -map 1:a -c:v libx264 -pix_fmt yuv420p -crf 20 -c:a aac -t "$LEN" "$OUT"
echo "offset $OFF; wrote $OUT"
