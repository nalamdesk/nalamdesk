#!/usr/bin/env bash
# A test host takes up each deploy's host files while it runs. A new server has
# them from its first boot; the deploy's SSM association runs this on one that
# is already there, so nothing is torn down (infra/clinics-stack.ts).
#   apply.sh [--prove]   --prove then tries the upgrade cases (prove-upgrades.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
LOG=/var/log/nalamdesk-apply.log

bash "$HERE/install.sh" > "$LOG" 2>&1 || { tail -n 40 "$LOG"; exit 1; }
# Only what says how the clinics fared: the output of this run is public.
grep -E "Clinic '|NalamDesk host ready|could not|did not|not upgraded|not be restored" "$LOG" || true
[ "${1:-}" != --prove ] || bash "$HERE/prove-upgrades.sh"
