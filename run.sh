#!/bin/bash
# Sequential benchmark: crane first, then camofox. Same URL list, concurrency 10.
# Requirements:
#   - crane-nightly on PATH      (curl -fsSL https://raw.githubusercontent.com/zig-whatwg/crane/main/install | bash)
#   - node >= 21 (global WebSocket)
#   - a running camofox-browser server (https://github.com/redf0x1/camofox-browser),
#     URL in CAMOFOX_URL (default http://localhost:9377)
set -uo pipefail
cd "$(dirname "$0")"
export CAMOFOX_URL="${CAMOFOX_URL:-http://localhost:9377}"
COOLDOWN=15
mkdir -p results

echo "== pre-clean =="
pkill -f crane-nightly 2>/dev/null; sleep 1
rm -f results/*-results.jsonl results/*-summary.json results/*-mem.csv results/sampler.pid

echo "== [1/2] CRANE =="
bash sampler.sh results/crane-mem.csv 2 "" 'crane-nightly' & echo $! > results/sampler.pid
node bench.mjs crane --out results/crane | tee results/crane-run.log
kill "$(cat results/sampler.pid)" 2>/dev/null; pkill -f 'sampler.sh results/crane-mem' 2>/dev/null
pkill -f crane-nightly 2>/dev/null
echo "== cooldown ${COOLDOWN}s =="; sleep $COOLDOWN

echo "== [2/2] CAMOFOX =="
CAMOFOX_PID=$(lsof -nP -i "${CAMOFOX_URL##*:}" -t 2>/dev/null | head -1)
echo "camofox server pid: ${CAMOFOX_PID:-none (remote server? sample memory there separately)}"
bash sampler.sh results/camofox-mem.csv 2 "${CAMOFOX_PID:-}" 'camoufox|Camoufox|firefox-bin|/firefox ' & echo $! > results/sampler.pid
node bench.mjs camofox --out results/camofox | tee results/camofox-run.log
kill "$(cat results/sampler.pid)" 2>/dev/null; pkill -f 'sampler.sh results/camofox-mem' 2>/dev/null
echo "== done: see results/*-summary.json =="
