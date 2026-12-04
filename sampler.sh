#!/bin/bash
# sampler.sh <out.csv> <interval_s> <explicit_pids_csv> <pgrep_pattern>
# Sums RSS (KB) of: explicit PIDs + their children + every process matching pattern.
out=$1; interval=${2:-2}; pids_in=${3:-}; pattern=${4:-__none__}
echo "unix_ts,rss_kb" > "$out"
while :; do
  pids=$( {
    [ -n "$pids_in" ] && echo "$pids_in" | tr ',' ' ' | while read -r p; do echo "$p"; pgrep -P "$p" 2>/dev/null; done
    pgrep -f "$pattern" 2>/dev/null
  } | grep -E '^[0-9]+$' | sort -un )
  total=0
  if [ -n "$pids" ]; then
    total=$(ps -o rss= -p $(echo $pids | tr ' ' ',') 2>/dev/null | awk '{s+=$1} END {print s+0}')
  fi
  echo "$(date +%s),$total" >> "$out"
  sleep "$interval"
done
