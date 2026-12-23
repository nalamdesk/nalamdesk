#!/usr/bin/env bash
# Tries the upgrade cases on a test host's two demo clinics: two on different
# versions, a version that does not start, an upgrade killed part way, and an
# upgrade while the other clinic is in use. Only made-up data is on such a host.
# The output goes to a public log: names, versions and times only.
set -euo pipefail

CONFIG=${NALAMDESK_HOST_CONFIG:-/etc/nalamdesk/host.env}
# shellcheck source=/dev/null
. "$CONFIG"
HOST=${HOST_SCRIPT:-/opt/nalamdesk-host/nalamdesk-host}
[ -n "${STOP_AT:-}" ] || { echo "only a test host is used for this" >&2; exit 1; }
[ -n "${SOURCE_REF:-}" ] || { echo "this host was not deployed from a commit" >&2; exit 1; }
read -r first second _ <<< "${DEMO_CLINICS:-}"
[ -n "${second:-}" ] || { echo "two demo clinics are needed" >&2; exit 1; }

REPO=ghcr.io/nalamdesk/nalamdesk-server
NEW="commit-$SOURCE_REF"
BROKEN="$REPO:broken-proof"
failed=0

image() { sed -n 's/^SERVER_IMAGE=//p' "$DATA_ROOT/versions/$1.env"; }
started() { docker inspect -f '{{.State.StartedAt}}' "nd-$1"; }
hello() {
    docker exec "nd-$1" node -e \
        "fetch('http://127.0.0.1:3000/api/server/hello').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1
}
serves() {
    local _
    for _ in $(seq 1 "${SERVE_TRIES:-90}"); do hello "$1" && return 0; sleep 1; done
    return 1
}
check() {
    local what=$1
    shift
    if "$@"; then echo "PASS: $what"; else echo "FAIL: $what"; failed=1; fi
}
same() { [ "$1" = "$2" ]; }
differs() { [ "$1" != "$2" ]; }
untouched() { same "$(started "$second")" "$second_started" && serves "$second"; }

check "$first answers" serves "$first"
check "$second answers" serves "$second"
# The deploy moves both first. Say so if one was left behind, and try once more.
if [ "$(image "$second")" != "$REPO:$NEW" ]; then
    echo "FAIL: $second was not moved by the deploy"
    failed=1
    "$HOST" upgrade "$second" "$NEW" 2>&1 || grep -viE 'password|recovery|join code|token' "$DATA_ROOT/upgrades/$second.check.log" | tail -n 25 | cut -c1-240
fi
second_started=$(started "$second")

echo "--- two clinics on different versions"
if [ -f "$DATA_ROOT/saved/$first.env" ]; then
    "$HOST" go-back "$first" 2>&1 || true
    check "$first runs another version than $second" differs "$(image "$first")" "$(image "$second")"
    check "$first answers on it" serves "$first"
    check "$second was not restarted" untouched
else
    echo "SKIPPED: $first has no earlier version to go back to"
fi
old=$(image "$first")

echo "--- a version that does not start"
printf 'FROM %s\nENTRYPOINT ["false"]\n' "$(image "$second")" | docker build -q -t "$BROKEN" - >/dev/null
if "$HOST" upgrade "$first" "$BROKEN" 2>&1; then moved=yes; else moved=no; fi
check "the upgrade was refused" same "$moved" no
check "$first is back on its version" same "$(image "$first")" "$old"
check "$first answers" serves "$first"
check "$second was not restarted" untouched
docker image rm -f "$BROKEN" >/dev/null 2>&1 || true

if [ "$old" = "$(image "$second")" ]; then
    echo "SKIPPED: interrupted upgrade, as both clinics run the deployed version"
else
    echo "--- an upgrade killed part way"
    # Its own process group, so that everything it started dies with it.
    setsid "$HOST" upgrade "$first" "$NEW" >/dev/null 2>&1 &
    pid=$!
    for _ in $(seq 1 600); do
        ! grep -qE 'PHASE=(saved|starting)' "$DATA_ROOT/upgrades/$first.state" 2>/dev/null || break
        sleep 0.2
    done
    check "it was part way" test -f "$DATA_ROOT/upgrades/$first.state"
    kill -9 -- "-$pid" 2>/dev/null || true
    wait "$pid" 2>/dev/null || true
    sleep "${SETTLE_SECONDS:-10}"
    "$HOST" recover 2>&1 || true
    check "$first is back on its version" same "$(image "$first")" "$old"
    check "$first answers" serves "$first"
    check "nothing is left half done" test ! -f "$DATA_ROOT/upgrades/$first.state"

    echo "--- an upgrade while the other clinic is in use"
    misses=$(mktemp)
    ( while true; do hello "$second" || echo x >> "$misses"; sleep 1; done ) &
    watcher=$!
    "$HOST" upgrade "$first" "$NEW" 2>&1 || true
    kill "$watcher" 2>/dev/null || true
    wait "$watcher" 2>/dev/null || true
    check "$first runs the deployed version" same "$(image "$first")" "$(image "$second")"
    check "$first answers" serves "$first"
    check "$second answered every second throughout" test ! -s "$misses"
    check "$second was not restarted" untouched
    rm -f "$misses"
fi

echo "--- size"
docker images "$REPO" --format '{{.Size}} image {{.Tag}}'
du -sh "$DATA_ROOT"/disks/*.img "$DATA_ROOT"/saved/*.img 2>/dev/null | sed "s|$DATA_ROOT/||" || true
df -h --output=size,used,avail "$DATA_ROOT" | tail -n 2
if [ "$failed" != 0 ]; then echo "Some upgrade cases FAILED."; exit 1; fi
echo "All upgrade cases passed."
