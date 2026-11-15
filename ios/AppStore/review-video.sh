#!/bin/zsh
# Records the App Review video on the simulator, with sound: a fresh install signs up by email,
# runs a workout, and deletes the account. Usage: AppStore/review-video.sh out.mp4 audiocap-binary
# The audio comes from ScreenCaptureKit (the simulator's video has none), so keep the Mac quiet.
set -e
OUT=${1:?out.mp4}; CAP=${2:?audiocap}
SIM=7A45BAA9-F1BF-44B8-819E-67EB0C859732
EMAIL="delivered+review$(date +%s)@resend.dev"; CODE=246810
WORK=$(mktemp -d); cd "${0:a:h}/.."
xcrun simctl boot $SIM 2>/dev/null || true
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
  -only-testing:CoachShots/Shots/testReviewVideo 2>&1 | grep -E "error|passed|failed" || true
kill -INT $VPID; kill -INT $APID; kill $WATCH 2>/dev/null || true
wait $VPID $APID 2>/dev/null || true
ASTART=$(awk '/FIRST_SAMPLE/{print $2}' "$WORK/cap.log")
# Audio began before the video: drop that much from its start.
OFF=$(perl -e "printf '%.3f', $VSTART - $ASTART")
ffmpeg -y -hide_banner -loglevel error -i "$WORK/video.mp4" -ss "$OFF" -i "$WORK/audio.m4a" \
  -map 0:v -map 1:a -c:v copy -c:a aac -shortest "$OUT"
echo "offset $OFF; wrote $OUT"
