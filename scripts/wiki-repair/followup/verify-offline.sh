#!/usr/bin/env bash
# 只读复核问答与开销。只运行判分和对账程序，不创建宿主实例，不调用模型。
set -eu
cd "$(dirname "$0")/../../.."
fix="$PWD/scripts/wiki-repair/followup"
archive="$PWD/docs/agent-memory-v2/wiki-followup"
export WORK
WORK=$(mktemp -d)
trap 'rm -rf -- "$WORK"' EXIT
export EV="$WORK/data"
mkdir -p "$EV" "$WORK/previous/src/orchestration/memoryV2"
(cd "$fix" && shasum -a 256 -c "$archive/study/protocol.sha256")
shasum -a 256 -c "$archive/current/before.sha256" "$archive/confirmation.sha256" "$archive/load.sha256" "$archive/joint/frozen.sha256"
for subset in study confirm current first-choice proof joint
do
  cp -R "$archive/$subset" "$EV/"
done
cp "$archive/qa.ndjson" "$archive/qa-pilot.ndjson" "$archive/load3.ndjson" "$archive/load-requests.ndjson" "$EV/"
cp "$archive/confirm/toolContract-2.6.0.ts.txt" "$WORK/previous/src/orchestration/memoryV2/toolContract.ts"
node "$fix/score.cjs" --replay
(cd "$WORK/previous" && node "$fix/confirm.cjs" replay)
check_report(){
  saved=$1
  shift
  node "$@" >"$WORK/recalculated"
  cmp "$WORK/recalculated" "$archive/$saved"
  printf '%s\n' "$saved 一致"
}
check_report proof/live.json "$fix/summary-score.cjs" live
check_report current/live.json "$fix/current-score.cjs" live
check_report current/live-inspect.json "$fix/current-inspect.cjs" live
check_report current/first-pass.log "$fix/current-read.cjs" live first-pass.ndjson
check_report first-choice/report.json "$fix/first-choice.cjs" report
check_report load-verify.json "$fix/load-verify.cjs"
check_report load-coverage.json "$fix/load-coverage.cjs"
check_report load-tail.json "$fix/load-tail.cjs"
check_report performance.json "$fix/load-report.cjs" "$EV/load3.ndjson" "$EV/qa.ndjson"
check_report joint/live.json "$fix/joint-score.cjs" live
check_report joint/live-audit.json "$fix/joint-audit.cjs" live
check_report joint/first-pass.log "$fix/joint-read.cjs" live first-pass.ndjson
printf '%s\n' '复算完成。只核对已记录的判据和读本，未代替独立第二人。'
