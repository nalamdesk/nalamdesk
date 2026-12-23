#!/usr/bin/env bash
# Tries a test host with many clinics at once, with made-up records only.
#   1. Gives one demo clinic two years of made-up records, backs it up to S3,
#      removes it and restores it (RESTORE_CLINIC; empty skips this).
#   2. Runs that many busy clinics beside the host's own, in containers capped
#      like a clinic's, and measures what staff would feel (PHASES).
# Nothing it starts is registered with the host, so none of it is backed up to
# S3 or brought back by a later deploy, and it is all removed at the end. It
# stops early if the public demo slows down or memory runs short.
# The output goes to a public log: names, numbers and times only.
set -euo pipefail
umask 077

HERE=$(cd "$(dirname "$0")" && pwd)
CONFIG=${NALAMDESK_HOST_CONFIG:-/etc/nalamdesk/host.env}
if [ -f "$CONFIG" ]; then
    # shellcheck source=/dev/null
    . "$CONFIG"
    [ -n "${STOP_AT:-}" ] || { echo "only a test host is used for this" >&2; exit 1; }
fi
DATA_ROOT=${DATA_ROOT:-/srv/nalamdesk}
RUN_ROOT=${RUN_ROOT:-/run/nalamdesk}
HOST=${HOST_SCRIPT:-/opt/nalamdesk-host/nalamdesk-host}
IMAGE=${IMAGE:-${SERVER_IMAGE:?IMAGE or SERVER_IMAGE is needed}}
CPUS=${CLINIC_CPUS:-0.35}
MEMORY=${CLINIC_MEMORY:-512m}
RESTORE_CLINIC=${RESTORE_CLINIC-demo-clinic}
PATIENTS=${SCALE_PATIENTS:-5000}
VISITS=${SCALE_VISITS:-20000}
# clinics:seconds-between-patients, one phase after another.
PHASES=${PHASES:-10:120 15:120 15:30}
PHASE_SECONDS=${PHASE_SECONDS:-360}
MIN_FREE_MB=${MIN_FREE_MB:-350}
DEMO_LIMIT_MS=${DEMO_LIMIT_MS:-1000}
WORK=$DATA_ROOT/scale-test
# The server image runs as this user.
SERVER_UID=10001

step() { echo; echo "== $*"; }
# Staff accounts exist only for this run.
PASSWORD=$(openssl rand -base64 18)

cleanup() {
    local status=$?
    trap - EXIT
    docker ps -aq --filter label=nalamdesk.scale | xargs -r docker rm -f >/dev/null 2>&1 || true
    docker network rm nd-scale >/dev/null 2>&1 || true
    rm -rf "$WORK"
    echo
    echo "Scale clinics removed."
    exit "$status"
}
trap cleanup EXIT

free_mb() { awk '/MemAvailable/ {print int($2 / 1024)}' /proc/meminfo; }
memory_of() { docker stats --no-stream --format '{{.Name}} {{.MemUsage}} cpu {{.CPUPerc}}' "$@" | sed 's| / [^ ]*||' | sort; }

step "Host"
echo "$(nproc) CPUs, $(awk '/MemTotal/ {print int($2 / 1024)}' /proc/meminfo) MB memory, $(free_mb) MB free"
docker ps --format '{{.Names}}' | sort | tr '\n' ' '; echo
# shellcheck disable=SC2046
memory_of $(docker ps -q) || true

rm -rf "$WORK"
mkdir -p "$WORK/base/data" "$WORK/base/run" "$WORK/base/secret"
openssl rand -base64 18 > "$WORK/base/secret/admin-password"
chown -R "$SERVER_UID:$SERVER_UID" "$WORK/base"

# $1 data folder, $2 key folder, $3 seed|count
in_vault() {
    docker run --rm --label nalamdesk.scale --network none --cpus 1 --memory 1g --cap-drop ALL --security-opt no-new-privileges \
        -v "$1:/var/lib/nalamdesk" -v "$2:/run/nalamdesk:ro" -v "$HERE:/scale:ro" \
        -e NALAMDESK_KEY_FILE=/run/nalamdesk/vault.key -e SCALE_PASSWORD="$PASSWORD" \
        -e SCALE_PATIENTS="$PATIENTS" -e SCALE_VISITS="$VISITS" \
        --entrypoint node "$4" /scale/seed.js "$3"
}

# The seed script must be readable by the container's user.
chmod 755 "$HERE"
chmod 644 "$HERE"/*.js

step "Made-up records: $PATIENTS patients and $VISITS visits"
docker run --rm --label nalamdesk.scale --network none \
    -v "$WORK/base/data:/var/lib/nalamdesk" -v "$WORK/base/run:/run/nalamdesk" \
    -v "$WORK/base/secret/admin-password:/run/secrets/admin-password:ro" \
    -e NALAMDESK_KEY_FILE=/run/nalamdesk/vault.key -e NALAMDESK_ADMIN_PASSWORD_FILE=/run/secrets/admin-password \
    "$IMAGE" init --clinic-name "Scale test" >/dev/null
in_vault "$WORK/base/data" "$WORK/base/run" seed "$IMAGE"
du -sh "$WORK/base/data" | cut -f1

# ----- Restore one hosted clinic from S3 ---------------------------------------

# Records that a restore must bring back. The audit log grows by restoring.
kept() { grep '^{' | tail -n 1 | jq -c 'del(.seconds, .audit_logs)'; }

restore_check() {
    # Not local: the trap below reads them after this function has returned.
    id=$1 unit="nalamdesk-clinic@$1.service" data="$DATA_ROOT/clinics/$1" disk="$DATA_ROOT/disks/$1.img"
    local image before after started
    image=$(sed -n 's/^SERVER_IMAGE=//p' "$DATA_ROOT/versions/$id.env")
    step "Restore '$id' from S3 with its made-up records"
    # Whatever stops this part way, the clinic is left running.
    trap 'mountpoint -q "$data" || mount "$data" || true
        [ -f "$data/clinic.env" ] || [ ! -f "$WORK/clinic.env" ] || cp "$WORK/clinic.env" "$data/clinic.env"
        systemctl start "$unit" || true' EXIT
    systemctl stop "$unit"
    in_vault "$data" "$RUN_ROOT/$id" seed "$image" > "$WORK/seed.out" || { echo "FAIL: '$id' was not seeded"; return 1; }
    before=$(kept < "$WORK/seed.out")
    systemctl start "$unit"
    local _
    for _ in $(seq 1 60); do
        [ "$(docker inspect -f '{{.State.Health.Status}}' "nd-$id" 2>/dev/null || true)" = healthy ] && break
        sleep 3
    done
    started=$SECONDS
    docker exec "nd-$id" nalamdesk-server backup >/dev/null
    "$HOST" offsite >/dev/null
    echo "backup written and copied to S3 in $((SECONDS - started))s"

    # Lose the clinic: the disk is kept aside until the restore is proven.
    systemctl stop "$unit"
    mkdir -p "$DATA_ROOT/saved"
    umount "$data"
    cp --reflink=auto "$disk" "$DATA_ROOT/saved/$id.scale-test.img"
    mount "$data"
    cp "$data/clinic.env" "$WORK/clinic.env"
    rm -f "$data/clinic.env"
    started=$SECONDS
    if "$HOST" restore "$id" > "$WORK/restore.out" 2>&1; then
        echo "restored and serving in $((SECONDS - started))s"
    else
        echo "FAIL: the restore did not finish; putting the disk back"
        grep -viE 'password|recovery|join code|token' "$WORK/restore.out" | tail -n 15 | cut -c1-200
        systemctl stop "$unit" || true
        umount "$data" || true
        cp --reflink=auto "$DATA_ROOT/saved/$id.scale-test.img" "$disk"
        mount "$data"
        systemctl start "$unit"
        return 1
    fi
    systemctl stop "$unit"
    after=$(in_vault "$data" "$RUN_ROOT/$id" count "$image" | kept) || after=unreadable
    systemctl start "$unit"
    echo "before: $before"
    echo "after:  $after"
    if [ "$before" = "$after" ]; then
        echo "PASS: every record came back"
        rm -f "$DATA_ROOT/saved/$id.scale-test.img"
    else
        echo "FAIL: the counts differ; the disk from before is in $DATA_ROOT/saved"
        return 1
    fi
}

failed=0
if [ -n "$RESTORE_CLINIC" ]; then
    if [ -f "$DATA_ROOT/clinics/$RESTORE_CLINIC/clinic.env" ]; then
        # On its own, so that any step that fails stops it (a shell ignores
        # "set -e" inside a command that is tested).
        set +e
        (set -e; restore_check "$RESTORE_CLINIC")
        [ $? = 0 ] || failed=1
        set -e
    else
        echo "FAIL: no clinic '$RESTORE_CLINIC' on this host"
        failed=1
    fi
fi

# ----- Many clinics at once ----------------------------------------------------

docker network create --internal nd-scale >/dev/null

hello() {
    docker exec "$1" node -e "fetch('http://127.0.0.1:3000/api/server/hello').then((r)=>process.exit(r.ok?0:1),()=>process.exit(1))" >/dev/null 2>&1
}

start_clinic() {
    local name=$1 dir="$WORK/$1"
    mkdir -p "$dir"
    cp -a "$WORK/base/data" "$WORK/base/run" "$dir/"
    # Capped as nalamdesk-clinic@.service caps a clinic. If memory runs out,
    # the kernel takes these before anything else.
    docker run -d --name "$name" --label nalamdesk.scale --network nd-scale --oom-score-adj 800 \
        --memory "$MEMORY" --memory-swap "$MEMORY" --cpus "$CPUS" --pids-limit 256 \
        --cap-drop ALL --security-opt no-new-privileges --read-only --tmpfs /tmp:size=64m \
        --log-opt max-size=10m --log-opt max-file=1 \
        -v "$dir/data:/var/lib/nalamdesk" -v "$dir/run:/run/nalamdesk:ro" \
        -e NALAMDESK_KEY_FILE=/run/nalamdesk/vault.key -e NALAMDESK_TLS=proxy \
        "$IMAGE" >/dev/null
}

join_code() {
    docker exec "$1" nalamdesk-server join-code --name Scale --minutes 30 | sed -n '/^Join code/{n;n;s/^ *//p;}'
}

demo_url=""
[ "$(docker inspect -f '{{.State.Running}}' nd-demo 2>/dev/null || true)" != true ] || demo_url=http://nd-demo:3000

running=0
for phase in $PHASES; do
    count=${phase%:*}
    every=${phase#*:}
    step "$count busy clinics, a new patient every ${every}s at each"
    free=$(free_mb)
    started=$SECONDS
    while [ "$running" -lt "$count" ]; do
        if [ "$(free_mb)" -lt $((MIN_FREE_MB + 150)) ]; then
            echo "STOPPED: only $(free_mb) MB free with $running busy clinics running, so no more were started"
            failed=1
            break
        fi
        running=$((running + 1))
        start_clinic "nd-scale-$running"
        sleep 3
    done
    clinics="[]"
    for i in $(seq 1 "$running"); do
        for _ in $(seq 1 90); do hello "nd-scale-$i" && break; sleep 2; done
    done
    echo "$running clinics up after $((SECONDS - started))s; free memory went from $free to $(free_mb) MB"
    for i in $(seq 1 "$running"); do
        for _ in 1 2 3; do join_code "nd-scale-$i"; done > "$WORK/codes-$i" &
    done
    wait
    for i in $(seq 1 "$running"); do
        codes=$(jq -R . "$WORK/codes-$i" | jq -sc .)
        clinics=$(jq -c --arg url "http://nd-scale-$i:3000" --argjson codes "$codes" '. + [{url: $url, codes: $codes}]' <<< "$clinics")
    done
    plan=$(jq -nc --argjson clinics "$clinics" --arg password "$PASSWORD" --arg demo "$demo_url" \
        --argjson seconds "$PHASE_SECONDS" --argjson every "$every" --argjson patients "$PATIENTS" \
        --argjson limit "$DEMO_LIMIT_MS" --argjson free "$MIN_FREE_MB" \
        '{clinics: $clinics, password: $password, demoUrl: $demo, seconds: $seconds, patientSeconds: $every,
          patients: $patients, demoLimitMs: $limit, minFreeMb: $free}')
    docker create -i --no-healthcheck --name nd-scale-driver --label nalamdesk.scale --network nd-scale --memory 512m \
        -v "$HERE:/scale:ro" --entrypoint node "$IMAGE" /scale/drive.js >/dev/null
    [ -z "$demo_url" ] || docker network connect nd-demo nd-scale-driver
    (
        sleep $((PHASE_SECONDS * 3 / 4))
        # shellcheck disable=SC2046
        memory_of $(docker ps -q) > "$WORK/stats.out" 2>/dev/null || true
    ) &
    sampler=$!
    status=0
    echo "$plan" | docker start -ai nd-scale-driver > "$WORK/phase.json" || status=$?
    cat "$WORK/phase.json"
    echo "memory and CPU late in the phase:"
    wait "$sampler" || true
    cat "$WORK/stats.out" 2>/dev/null || true
    rm -f "$WORK/stats.out"
    echo "out-of-memory kills: $(for c in $(docker ps -aq --filter label=nalamdesk.scale); do docker inspect -f '{{.State.OOMKilled}}' "$c"; done | grep -c true || true)"
    docker rm -f nd-scale-driver >/dev/null
    if [ "$status" != 0 ]; then
        echo "STOPPED: the run ended early (status $status)"
        failed=1
        break
    fi
done

[ "$failed" = 0 ] && echo && echo "Scale test finished."
exit "$failed"
