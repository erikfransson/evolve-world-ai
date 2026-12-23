#!/bin/sh
# Remakes everything that depends on the content of src/sim/maps/clock.ts: the prebuilt map file, the test pins
# (tests/typescript/clockPins.json), the ground pictures with their hashes (src/live/maps/clock-*) and the landing card's map
# (src/ui/landing/live-map.webp, liveMapGrid.ts). Needs Chrome.
# Run from anywhere: src/typescript/scripts/remakeClockAssets.sh
set -e
cd "$(dirname "$0")/.."
N="nice -n 19 ionice -c3 chrt --idle 0"
# The generator reports realm areas and gaps on stderr (routine, left visible); the spec is replaced only by a successful, non-empty run.
trap 'rm -f src/sim/maps/clock.ts.new' EXIT
$N node scripts/maps/clock.mjs > src/sim/maps/clock.ts.new
test -s src/sim/maps/clock.ts.new
mv src/sim/maps/clock.ts.new src/sim/maps/clock.ts
$N node scripts/buildMapAsset.ts
MAP=clock $N node scripts/buildMapImage.ts
$N node scripts/landing/buildLandingMap.ts
