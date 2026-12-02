#!/usr/bin/env bash
# INDEPENDENT corpus for the race detector: real code written by other sessions, taken from 18 commits whose
# message says they fix a race / duplicate / lost update. For each commit, the changed lib/ and app/ files are
# extracted BEFORE (parent) and AFTER the fix, and the detector runs on both. Labels come from the fixing commits
# themselves (code before a race fix = suspect, after = fixed), then a human reads each HIGH finding.
# Measured 02/12/2026 (session B): 188 files; HIGH findings = 2 (both true: agent balance before 2b254b360);
# 0 HIGH on any "after" file; LOW = auctions before 58fb296bc (true, check-then-write class) + 1 snapshot (false).
# Precision HIGH 2/2 (Wilson 95 % lower bound ≈ 0.34 — far too few cases to justify blocking CI).
# Class coverage: only 2 of the 18 race fixes are of the class the detector targets (arithmetic on a value read);
# the others (idempotent webhooks, check-then-act, reversal amounts) need other detectors.
set -euo pipefail
COMMITS="2b254b360 75e34747f 7b8d1b605 5a93824f5 d6dd8fc09 6adeceb12 c042e82e8 618c5fd26 6fb84b51d b3a9b7c90 a9e922fb5 0ddaa2e49 58fb296bc 1f12f6fd7 e67df0eb6 79efb11c5 f7f984b71 c5354ce76"
out=$(mktemp -d)
for c in $COMMITS; do
  for side in before after; do
    ref=$c; [ "$side" = before ] && ref="$c^"
    for f in $(git diff --name-only "$c^" "$c" -- 'lib/*.ts' 'app/*.ts' | grep -v __tests__ || true); do
      mkdir -p "$out/$c/$side/$(dirname "$f")"
      git show "$ref:$f" > "$out/$c/$side/$f" 2>/dev/null || true
    done
  done
done
echo "files: $(find "$out" -name '*.ts' | wc -l)"
for d in "$out"/*/*; do node scripts/check-read-then-write.mjs "$d" | grep -E "^(HIGH|low)" | sed "s|$out/||" || true; done
