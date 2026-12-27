#!/usr/bin/env bash
# A test host takes up each deploy's host files while it runs. A new server has
# them from its first boot; the deploy's SSM association runs this on one that
# is already there, so nothing is torn down (infra/clinics-stack.ts).
#   apply.sh [--prove]   --prove then tries the upgrade cases (prove-upgrades.sh)
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)
LOG=${APPLY_LOG:-/var/log/nalamdesk-apply.log}

# Why an earlier upgrade's offline check failed. Such a log stays on the host
# (it is not for Session Manager's history on a host with real clinics); a test
# host holds only made-up data.
check_logs() {
    local log id
    for log in /srv/nalamdesk/upgrades/*.check.log; do
        [ -f "$log" ] || continue
        # Only our own test clinics' logs may leave the host.
        id=$(basename "$log" .check.log)
        [[ " ${DEMO_CLINICS:-} " == *" $id "* ]] || continue
        grep -qiE 'error|exception|fatal|denied|cannot|refus|check failed' "$log" || continue
        echo "--- $(basename "$log") ($(date -u -r "$log" +%FT%TZ))"
        grep -viE 'password|recovery|join code|token' "$log" | tail -n 25 | cut -c1-240
    done
}

# The settings this deploy brought.
# shellcheck source=/dev/null
. "$HERE/host.env"
# The output of this run is public: no clinic that signed up is named in it.
public() {
    # shellcheck disable=SC2086  # one argument for each of our clinics
    bash "$HERE/public-log.sh" ${DEMO_CLINICS:-} ${PUBLIC_DEMO:-}
}
check_logs | public
bash "$HERE/install.sh" > "$LOG" 2>&1 || { tail -n 40 "$LOG" | public; exit 1; }
# Only what says how the clinics fared.
grep -E "Clinic '|NalamDesk host ready|Sealed records|sealed records|stops at|could not|did not|not upgraded|not be restored" "$LOG" | public || true
# A clinic left on its old version fails the deploy: the host serves, but not this commit.
if grep -q "^clinic '.*' was not upgraded" "$LOG"; then
    echo "A clinic was not upgraded to this deploy." >&2
    exit 1
fi
[ "${1:-}" != --prove ] || bash "$HERE/prove-upgrades.sh"
