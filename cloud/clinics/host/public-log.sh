#!/usr/bin/env bash
# Hides clinics' link names from what ends up in a public build log: a clinic
# that signed up has not agreed to be named there. The arguments are our own
# test clinics, which stay as they are.
#   some output | public-log.sh demo-clinic demo-two demo
set -euo pipefail
# The host's own containers, and the load test's.
ours="caddy|sealed|signup|scale(-[a-z0-9]+)*"
for name in "$@"; do
    [[ "$name" =~ ^[a-z0-9][a-z0-9-]*$ ]] && ours="$ours|$name"
done
# Where a name shows: quoted, in a path, a container, a unit or an address.
before="(clinics|disks|versions|upgrades|saved|results|failed)/|nalamdesk-clinic@|(^|[^a-z0-9-])nd-|//|'"
# Ours are marked first, so that the second pass steps over them.
mark=$'\001'
# It loops, since two names side by side share the space between them.
exec sed -u -E -e ':ours' \
    -e "s#($before)($ours)([^a-z0-9-]|\$)#\1$mark\4\6#" -e 't ours' \
    -e "s#((clinics|disks|versions|upgrades|saved|results|failed)/|nalamdesk-clinic@)[a-z0-9][a-z0-9-]*#\1hidden#g" \
    -e "s#(^|[^a-z0-9-])nd-[a-z0-9][a-z0-9-]*#\1nd-hidden#g" \
    -e "s#//[a-z0-9][a-z0-9-]*\.clinics([.-])#//hidden.clinics\1#g" \
    -e "s#'[a-z0-9][a-z0-9-]+'#'hidden'#g" \
    -e "s#$mark##g"
