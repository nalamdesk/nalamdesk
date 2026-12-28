#!/usr/bin/env bash
# Sets up or updates a NalamDesk clinic host (Amazon Linux 2023, arm64).
# Safe to run again: the user data runs it at first boot, and
# `npm run clinic -- update-host` runs it after a deploy. Both copy the files
# from S3 to a temporary folder first and run this from there.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)

install -d -m 755 /etc/nalamdesk /etc/nalamdesk/caddy /opt/nalamdesk-host
# What clinics without a version record have been running. Kept until they are
# recorded, so that a run that stops part way does not forget it.
previous=/etc/nalamdesk/unrecorded-image
[ -s "$previous" ] || sed -n 's/^SERVER_IMAGE=//p' /etc/nalamdesk/host.env > "$previous" 2>/dev/null || true
previous_image=$(cat "$previous")
install -m 600 "$HERE/host.env" /etc/nalamdesk/host.env
# shellcheck source=/dev/null
. /etc/nalamdesk/host.env
install -m 755 "$HERE/nalamdesk-host" /opt/nalamdesk-host/nalamdesk-host
# The sign-up page's files, which its container mounts.
rm -rf /opt/nalamdesk-host/signup
install -d -m 755 /opt/nalamdesk-host/signup
install -m 644 "$HERE"/signup/* /opt/nalamdesk-host/signup/

dnf install -y -q docker xfsprogs jq >/dev/null
systemctl enable --now docker >/dev/null 2>&1

# 1 GB of swap on small instances, so a sign-in burst or an image build cannot run out of memory.
if [ ! -f /swapfile ] && [ "$(awk '/MemTotal/ {print $2}' /proc/meminfo)" -lt 6000000 ]; then
    dd if=/dev/zero of=/swapfile bs=1M count=1024 status=none
    chmod 600 /swapfile
    mkswap /swapfile >/dev/null
    echo '/swapfile none swap defaults 0 0' >> /etc/fstab
fi
swapon -a

# Clinic data lives on its own EBS volume (daily snapshots), mounted at DATA_ROOT.
# A test host has no data volume: everything is on the root disk.
if [ -n "$DATA_VOLUME_ID" ] && ! mountpoint -q "$DATA_ROOT"; then
    device="/dev/disk/by-id/nvme-Amazon_Elastic_Block_Store_${DATA_VOLUME_ID//-/}"
    for _ in $(seq 1 60); do [ -e "$device" ] && break; sleep 5; done
    [ -e "$device" ] || { echo "data volume $DATA_VOLUME_ID is not attached" >&2; exit 1; }
    blkid "$device" >/dev/null 2>&1 || mkfs.xfs -q "$device"
    uuid=$(blkid -s UUID -o value "$device")
    install -d -m 755 "$DATA_ROOT"
    grep -q "$uuid" /etc/fstab || echo "UUID=$uuid $DATA_ROOT xfs defaults,nofail 0 2" >> /etc/fstab
    mount "$DATA_ROOT"
fi
install -d -m 755 "$DATA_ROOT/clinics" "$DATA_ROOT/versions"
# Before the new units, which need each clinic's record, and before any download
# moves a tag such as latest.
/opt/nalamdesk-host/nalamdesk-host record-versions "$previous_image"
rm -f "$previous"

install -m 644 "$HERE"/nalamdesk-clinic@.service "$HERE"/nalamdesk-caddy.service \
    "$HERE"/nalamdesk-imds-block.service "$HERE"/nalamdesk-offsite.service "$HERE"/nalamdesk-offsite.timer \
    "$HERE"/nalamdesk-final-backup.service "$HERE"/nalamdesk-stop.service \
    "$HERE"/nalamdesk-recover.service "$HERE"/nalamdesk-recover.timer \
    "$HERE"/nalamdesk-deadlines.service "$HERE"/nalamdesk-deadlines.timer \
    "$HERE"/nalamdesk-requests.service "$HERE"/nalamdesk-requests.timer \
    "$HERE"/nalamdesk-demo.service "$HERE"/nalamdesk-demo-reset.service "$HERE"/nalamdesk-demo-reset.timer \
    "$HERE"/nalamdesk-signup.service "$HERE"/nalamdesk-signups.service "$HERE"/nalamdesk-signups.path "$HERE"/nalamdesk-signups.timer \
    "$HERE"/nalamdesk-sealed.service "$HERE"/nalamdesk-sealed-check.service "$HERE"/nalamdesk-sealed-check.timer \
    "$HERE"/nalamdesk-sealed-credentials.service "$HERE"/nalamdesk-sealed-credentials.timer \
    /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nalamdesk-imds-block.service nalamdesk-offsite.timer nalamdesk-recover.timer nalamdesk-deadlines.timer nalamdesk-requests.timer >/dev/null 2>&1

# The hard stop comes first, so it holds even if something below fails.
if [ -n "$STOP_AT" ]; then
    printf '[Unit]\nDescription=Hard stop for this NalamDesk test host\n\n[Timer]\nOnCalendar=%s\nPersistent=true\nAccuracySec=1min\n\n[Install]\nWantedBy=timers.target\n' \
        "$STOP_AT" > /etc/systemd/system/nalamdesk-stop.timer
    systemctl daemon-reload
    systemctl enable nalamdesk-stop.timer >/dev/null 2>&1
    systemctl restart nalamdesk-stop.timer
    echo "This host stops at $STOP_AT."
fi

# SERVER_IMAGE is what a new clinic (and the public demo) starts on. Without a
# commit it is a release, whose tag is downloaded again. A commit's image is the
# one the deploy left in the asset bucket (SERVER_IMAGE_ARCHIVE).
if [ -z "$SOURCE_REF" ]; then
    docker pull -q "$SERVER_IMAGE" >/dev/null
else
    /opt/nalamdesk-host/nalamdesk-host fetch-image "$SERVER_IMAGE"
fi
if ! docker image inspect "$CADDY_IMAGE" >/dev/null 2>&1 && ! docker pull -q "$CADDY_IMAGE" >/dev/null; then
    echo "Building Caddy with the rate limiter..."
    docker build -q -t "$CADDY_IMAGE" - < "$HERE/caddy.Dockerfile" >/dev/null
fi

# Caddy is shared by every clinic, so it restarts only when what it runs changes.
caddy_runs=$({ echo "$CADDY_IMAGE $DATA_ROOT"; cat /etc/systemd/system/nalamdesk-caddy.service; } | sha256sum | cut -d' ' -f1)
systemctl enable nalamdesk-caddy.service >/dev/null 2>&1
if [ "$(cat /etc/nalamdesk/caddy.sha256 2>/dev/null || true)" = "$caddy_runs" ] && systemctl is-active --quiet nalamdesk-caddy.service; then
    /opt/nalamdesk-host/nalamdesk-host caddy-refresh
else
    systemctl restart nalamdesk-caddy.service
    echo "$caddy_runs" > /etc/nalamdesk/caddy.sha256
fi
# Clinics keep running their own versions: only a stopped one is started.
for env in "$DATA_ROOT"/clinics/*/clinic.env; do
    [ -f "$env" ] || continue
    id=$(basename "$(dirname "$env")")
    systemctl enable --now "nalamdesk-clinic@$id.service" >/dev/null 2>&1
done
systemctl enable --now nalamdesk-final-backup.service >/dev/null 2>&1

if [ -n "${PUBLIC_DEMO:-}" ]; then
    /opt/nalamdesk-host/nalamdesk-host demo-setup || echo "the public demo did not start" >&2
else
    systemctl disable --now nalamdesk-demo-reset.timer nalamdesk-demo.service >/dev/null 2>&1 || true
fi

if [ -n "${SIGNUP:-}" ]; then
    /opt/nalamdesk-host/nalamdesk-host signup-setup || echo "the sign-up page did not start" >&2
else
    systemctl disable --now nalamdesk-signups.path nalamdesk-signups.timer nalamdesk-signup.service >/dev/null 2>&1 || true
fi

if [ -n "${SEALED:-}" ]; then
    /opt/nalamdesk-host/nalamdesk-host sealed-setup || echo "the sealed records trial did not start" >&2
else
    systemctl disable --now nalamdesk-sealed-check.timer nalamdesk-sealed-credentials.timer nalamdesk-sealed.service >/dev/null 2>&1 || true
fi

# Bring back any clinic S3 holds, then make sure the demo clinic exists.
if [ -n "$STOP_AT" ]; then
    /opt/nalamdesk-host/nalamdesk-host restore-all || echo "some clinics could not be restored" >&2
fi
for id in $DEMO_CLINICS; do
    /opt/nalamdesk-host/nalamdesk-host ensure "$id" "Demo: $id" || echo "demo clinic $id did not start" >&2
done
# A test host runs one commit: move its clinics up to it, so that every test
# deploy tries an upgrade too. Hosts that stay upgrade a clinic only when asked.
if [ -n "$STOP_AT" ] && [ -n "$SOURCE_REF" ]; then
    for env in "$DATA_ROOT"/clinics/*/clinic.env; do
        [ -f "$env" ] || continue
        id=$(basename "$(dirname "$env")")
        /opt/nalamdesk-host/nalamdesk-host upgrade "$id" "commit-$SOURCE_REF" || echo "clinic '$id' was not upgraded" >&2
    done
fi
echo "NalamDesk host ready."
