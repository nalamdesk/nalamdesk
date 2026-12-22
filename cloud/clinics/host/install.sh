#!/usr/bin/env bash
# Sets up or updates a NalamDesk clinic host (Amazon Linux 2023, arm64).
# Safe to run again: the user data runs it at first boot, and
# `npm run clinic -- update-host` runs it after a deploy. Both copy the files
# from S3 to a temporary folder first and run this from there.
set -euo pipefail
HERE=$(cd "$(dirname "$0")" && pwd)

install -d -m 755 /etc/nalamdesk /etc/nalamdesk/caddy /opt/nalamdesk-host
install -m 600 "$HERE/host.env" /etc/nalamdesk/host.env
# shellcheck source=/dev/null
. /etc/nalamdesk/host.env
install -m 755 "$HERE/nalamdesk-host" /opt/nalamdesk-host/nalamdesk-host

dnf install -y -q docker xfsprogs >/dev/null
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
install -d -m 755 "$DATA_ROOT/clinics"

install -m 644 "$HERE"/nalamdesk-clinic@.service "$HERE"/nalamdesk-caddy.service \
    "$HERE"/nalamdesk-imds-block.service "$HERE"/nalamdesk-offsite.service "$HERE"/nalamdesk-offsite.timer \
    "$HERE"/nalamdesk-final-backup.service "$HERE"/nalamdesk-stop.service \
    "$HERE"/nalamdesk-demo.service "$HERE"/nalamdesk-demo-reset.service "$HERE"/nalamdesk-demo-reset.timer \
    /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now nalamdesk-imds-block.service nalamdesk-offsite.timer >/dev/null 2>&1

# The hard stop comes first, so it holds even if something below fails.
if [ -n "$STOP_AT" ]; then
    printf '[Unit]\nDescription=Hard stop for this NalamDesk test host\n\n[Timer]\nOnCalendar=%s\nPersistent=true\nAccuracySec=1min\n\n[Install]\nWantedBy=timers.target\n' \
        "$STOP_AT" > /etc/systemd/system/nalamdesk-stop.timer
    systemctl daemon-reload
    systemctl enable nalamdesk-stop.timer >/dev/null 2>&1
    systemctl restart nalamdesk-stop.timer
fi

# The deploy workflow publishes both images before it creates the host, so they
# are normally just downloaded. One that cannot be is built here, which takes a
# small machine a long time. Without a commit, pull the published release.
if [ -z "$SOURCE_REF" ]; then
    docker pull -q "$SERVER_IMAGE" >/dev/null
elif ! docker image inspect "$SERVER_IMAGE" >/dev/null 2>&1 && ! docker pull -q "$SERVER_IMAGE" >/dev/null; then
    echo "Building the server image from $SOURCE_REF..."
    src=$(mktemp -d /var/tmp/nalamdesk-src.XXXXXX)
    curl -fsSL "https://github.com/nalamdesk/nalamdesk/archive/$SOURCE_REF.tar.gz" | tar -xz -C "$src" --strip-components=1
    docker build -q -f "$src/desktop/packaging/server/Dockerfile" -t "$SERVER_IMAGE" \
        --build-arg "NALAMDESK_BUILD_COMMIT=$SOURCE_REF" "$src/desktop" >/dev/null
    rm -rf "$src"
fi
if ! docker image inspect "$CADDY_IMAGE" >/dev/null 2>&1 && ! docker pull -q "$CADDY_IMAGE" >/dev/null; then
    echo "Building Caddy with the rate limiter..."
    docker build -q -t "$CADDY_IMAGE" - < "$HERE/caddy.Dockerfile" >/dev/null
fi

systemctl enable nalamdesk-caddy.service >/dev/null 2>&1
systemctl restart nalamdesk-caddy.service
# Restart clinics so an image change takes effect: a few seconds of downtime each.
for env in "$DATA_ROOT"/clinics/*/clinic.env; do
    [ -f "$env" ] || continue
    id=$(basename "$(dirname "$env")")
    systemctl enable "nalamdesk-clinic@$id.service" >/dev/null 2>&1
    systemctl restart "nalamdesk-clinic@$id.service"
done
systemctl enable --now nalamdesk-final-backup.service >/dev/null 2>&1

if [ -n "${PUBLIC_DEMO:-}" ]; then
    /opt/nalamdesk-host/nalamdesk-host demo-setup || echo "the public demo did not start" >&2
else
    systemctl disable --now nalamdesk-demo-reset.timer nalamdesk-demo.service >/dev/null 2>&1 || true
fi

# Bring back any clinic S3 holds, then make sure the demo clinic exists.
if [ -n "$STOP_AT" ]; then
    /opt/nalamdesk-host/nalamdesk-host restore-all || echo "some clinics could not be restored" >&2
fi
for id in $DEMO_CLINICS; do
    /opt/nalamdesk-host/nalamdesk-host ensure "$id" "Demo: $id" || echo "demo clinic $id did not start" >&2
done
echo "NalamDesk host ready."
