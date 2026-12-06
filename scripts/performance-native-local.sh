#!/usr/bin/env bash
# Native App comparison on a dedicated Mac, the acceptance path while the hosted job is advisory.
# Mirrors the `native` job in .github/workflows/performance.yml: two source checkouts, the
# candidate's frozen harness copied into the baseline, scenario-interleaved measurements, the same
# combine and compare steps and the same thresholds. Nothing here changes a threshold.
#
# Usage: scripts/performance-native-local.sh <baseline-ref> [candidate-ref] [output-dir]
#   candidate-ref defaults to HEAD; output-dir defaults to a new directory under $TMPDIR.
# Run it from a clean checkout of this repository on an otherwise idle Mac. The bench creates its
# own temporary HOME, userData and workspaces; it never reads the real ~/.scry.
set -euo pipefail
# Same job-level env as CI's native job.
export QODER_SKIP_DOWNLOAD=1

if [ "$(uname -s)" != Darwin ]; then
  echo "performance-native-local: the native comparison is defined on macOS only" >&2
  exit 2
fi
baseline_ref=${1:?usage: performance-native-local.sh <baseline-ref> [candidate-ref] [output-dir]}
candidate_ref=${2:-HEAD}
repo=$(git rev-parse --show-toplevel)
baseline_sha=$(git -C "$repo" rev-parse --verify "$baseline_ref^{commit}")
candidate_sha=$(git -C "$repo" rev-parse --verify "$candidate_ref^{commit}")
work=$(mktemp -d "${TMPDIR:-/tmp}/scry-native-local.XXXXXX")
results=${3:-$work/native-results}
mkdir -p "$results"
cleanup() {
  git -C "$repo" worktree remove --force "$work/baseline" 2>/dev/null || true
  git -C "$repo" worktree remove --force "$work/candidate" 2>/dev/null || true
}
trap cleanup EXIT

git -C "$repo" worktree add --detach "$work/baseline" "$baseline_sha" >/dev/null
git -C "$repo" worktree add --detach "$work/candidate" "$candidate_sha" >/dev/null
printf 'baseline %s\ncandidate %s\nhost %s\n' "$baseline_sha" "$candidate_sha" "$(sysctl -n machdep.cpu.brand_string 2>/dev/null || uname -m)" | tee "$results/revisions.txt"

cd "$work"
cp candidate/.npmrc baseline/.npmrc
(cd baseline && npm ci) > "$results/baseline-install.log" 2>&1
(cd candidate && npm ci) > "$results/candidate-install.log" 2>&1
# As in CI's "Prepare Electron executables": fetch the Electron binary now, so its download
# progress never reaches a bench's stdout (the bench prints its JSON result there).
for side in baseline candidate; do
  (cd "$side" && node -e "require('node:fs').accessSync(require('electron'))") > "$results/$side-electron-ready.log" 2>&1
done
for file in $(cd candidate && node --input-type=module -e "import { nativeHarnessFiles } from './scripts/performance-native.mjs'; console.log(nativeHarnessFiles.join(' '))"); do
  mkdir -p "baseline/$(dirname "$file")"
  cp "candidate/$file" "baseline/$file"
done
for side in baseline candidate; do
  (cd "$side" && ./node_modules/.bin/electron-builder install-app-deps && npm run build) > "$results/$side-build.log" 2>&1
done

status=0
for scenario in markdown short short-heavy paged; do
  for side in baseline candidate; do
    (cd "$side" && node .agents/skills/scry-performance-climb/scripts/timing-run.mjs "native-$side-$scenario" -- \
      node scripts/performance-native-run.mjs bench "$results/$side-$scenario.json" "$scenario") \
      > "$results/$side-$scenario-timing.log" 2>&1 || status=$?
  done
done
for side in baseline candidate; do
  (cd "$side" && node scripts/performance-native-run.mjs combine "$results/$side.json" \
    "$results/$side-markdown.json" "$results/$side-short.json" "$results/$side-short-heavy.json" "$results/$side-paged.json") \
    2>&1 | tee "$results/$side-combine.log" || status=$?
done
if [ "$status" -ne 0 ]; then
  echo "performance-native-local: a measurement or combine step failed; see $results" >&2
  exit "$status"
fi
node candidate/scripts/performance-native-run.mjs compare "$results/baseline.json" "$results/candidate.json" "$results/report.md" || status=$?
echo "performance-native-local: report at $results/report.md (exit $status)"
exit "$status"
