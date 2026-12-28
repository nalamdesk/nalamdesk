// Stand-ins for the programs host/nalamdesk-host runs. Each logs its arguments
// to $STUB_LOG and keeps what it must remember in $STUB_DIR.
export const STUBS: Record<string, string> = {
    // Images are files in $STUB_DIR/images; a registry image's digest is that of its name.
    docker: `#!/usr/bin/env bash
echo "docker $*" >> "$STUB_LOG"
key() { printf '%s' "$1" | tr '/:@' '___'; }
digest_of() { case "$1" in *@sha256:*) echo "\${1#*@sha256:}" ;; *) printf '%s' "$1" | sha256sum | cut -d' ' -f1 ;; esac; }
mkdir -p "$STUB_DIR/images"
case "$1" in
  tag) touch "$STUB_DIR/images/$(key "$3")" ;;
  load) read -r ref || exit 1; touch "$STUB_DIR/images/$(key "$ref")" ;;
  pull)
    ref="\${@: -1}"
    [ -f "$STUB_DIR/no-pull" ] && exit 1
    touch "$STUB_DIR/images/$(key "$ref")"
    mkdir -p "$STUB_DIR/releases"
    if [[ "$ref" =~ :v([0-9.]+)$ ]]; then echo "\${BASH_REMATCH[1]}" > "$STUB_DIR/releases/$(digest_of "$ref")"; fi ;;
  image)
    ref="\${@: -1}"
    case "$ref" in sha256:*) ref=$(cat "$STUB_DIR/running-ref") ;; esac
    [ -f "$STUB_DIR/images/$(key "$ref")" ] || [ -f "$STUB_DIR/running-ref" ] || exit 1
    [ -f "$STUB_DIR/local-build" ] && exit 0
    repo="\${ref%@*}"; echo "\${repo%:*}@sha256:$(digest_of "$ref")" ;;
  run)
    case "$*" in
      *"--entrypoint node"*) cat "$STUB_DIR/releases/$(digest_of "\${@: -3:1}")" 2>/dev/null || cat "$STUB_DIR/release" 2>/dev/null || echo 0.0.15; exit 0 ;;
      "run -d "*)
        # The offline check: a new version changes the data it opens.
        image="\${@: -1}"
        echo "$image" > "$STUB_DIR/check-image"
        id=\${4#nd-}; id=\${id%-check}
        echo "migrated" >> "$DATA_DIR/disks/$id.img"
        [ -f "$STUB_DIR/power-cut" ] && kill -9 $PPID
        exit 0 ;;
    esac
    for arg in "$@"; do
      case "$arg" in *:/run/nalamdesk) dir=\${arg%%:*}; head -c 32 /dev/urandom > "$dir/vault.key" ;; esac
    done
    echo "[DB] Migrating to v1..."
    echo "Running Migration v1 (Baseline)..."
    echo "  Recovery code:  ABCD-EFGH" ;;
  inspect)
    case "$*" in
      *Health*) echo healthy ;;
      *State.Status*) cat "$STUB_DIR/status" 2>/dev/null || echo running ;;
      *Running*nd-caddy*) echo true ;;
      *Running*) [ -f "$STUB_DIR/status" ] && echo false || echo true ;;
      *Config.Image*) cat "$STUB_DIR/running-ref" 2>/dev/null || exit 1 ;;
      *.Image*) echo sha256:abc ;;
    esac ;;
  network)
    [ "$2" = inspect ] && [ ! -f "$STUB_DIR/net-$3" ] && exit 1
    [ "$2" = create ] && touch "$STUB_DIR/net-$3"
    exit 0 ;;
  exec)
    case "$*" in
      *join-code*)
        # "join-code-real": as the server prints it.
        if [ -f "$STUB_DIR/join-code-real" ]; then
          printf 'Join code for "First computer":\\n\\n  %s\\n\\nIt works once, until 2027-01-02T10:30:00.000Z. Enter it on the computer.\\n' "$(cat "$STUB_DIR/join-code-real")"
        else
          echo "Join code: JOIN-1234"
        fi ;;
      *invite.js*--cancel*) echo "Cancelled." ;;
      *"invite.js --erase clinic-0000000000000000") echo not-on-disk; echo "clinic-0000000000000000/" ;;
      *invite.js*--erase*) echo ".recovery/aaaa"; echo ".organisations/100000000000"; echo "\${@: -1}/" ;;
      *invite.js*) echo "AAAAAAAAAAAAAAAAAAAAAA" ;;
      *healthz*) [ -f "$STUB_DIR/sealed-down" ] && exit 1; exit 0 ;;
      *" backup") [ -f "$STUB_DIR/no-backup" ] || [ -f "$STUB_DIR/down" ] && exit 1 ;;
      *"/api/server/hello"*)
        # "slow-start": nothing answers the first time it is asked.
        [ -f "$STUB_DIR/slow-start" ] && rm "$STUB_DIR/slow-start" && exit 1
        # "down": the clinic as it is now serves nothing, until it has another image.
        [ -f "$STUB_DIR/down" ] && [ "\${2%-check}" = "$2" ] && grep -q "$(cat "$STUB_DIR/down")" "$DATA_DIR/versions/\${2#nd-}.env" && exit 1
        # A container answers with its image's release, unless that image is broken.
        case "$2" in
          *-check) image=$(cat "$STUB_DIR/check-image"); broken="$STUB_DIR/broken-check" ;;
          *) image=$(sed -n 's/^SERVER_IMAGE=//p' "$DATA_DIR/versions/\${2#nd-}.env"); broken="$STUB_DIR/broken-live" ;;
        esac
        [ -f "$broken" ] && [ "$image" = "$(cat "$broken")" ] && exit 1
        if [ -f "$STUB_DIR/unnamed" ]; then printf unknown; else cat "$STUB_DIR/releases/$(digest_of "$image")" 2>/dev/null || printf 0.0.15; fi ;;
    esac
    exit 0 ;;
esac
`,
    aws: `#!/usr/bin/env bash
echo "aws $*" >> "$STUB_LOG"
if [ "$1 $2" = "ssm get-parameter" ]; then
  name=$4
  if [ -f "$STUB_DIR/ssm-down" ]; then echo "An error occurred (ThrottlingException)" >&2; exit 254; fi
  [ -f "$STUB_DIR/param\${name//\\//_}" ] || { echo "An error occurred (ParameterNotFound)" >&2; exit 254; }
  cat "$STUB_DIR/param\${name//\\//_}"; exit 0
fi
if [ "$1 $2" = "sts assume-role" ]; then
  [ -f "$STUB_DIR/no-role" ] && exit 254
  echo '{"Credentials":{"AccessKeyId":"k","SecretAccessKey":"s","SessionToken":"t"}}'; exit 0
fi
if [ "$1 $2" = "s3api list-objects-v2" ]; then
  if [[ "$*" == *--delimiter* ]]; then
    if [ -f "$STUB_DIR/s3-clinic" ]; then echo "clinics/$(cat "$STUB_DIR/s3-clinic")/"; else echo None; fi
  elif [ -f "$STUB_DIR/s3-clinic" ]; then echo "clinics/$(cat "$STUB_DIR/s3-clinic")/latest.ndbackup"; else echo None; fi
  exit 0
fi
# The size of the clinic backup S3 holds: the local file's, unless named in not-in-s3.
if [ "$1 $2" = "s3api head-object" ]; then
  key=$6; rest=\${key#clinics/}
  grep -qxF "\${key##*/}" "$STUB_DIR/not-in-s3" 2>/dev/null && { echo "An error occurred (404)" >&2; exit 254; }
  stat -c %s "$DATA_DIR/clinics/\${rest%%/*}/backups/\${key##*/}"; exit 0
fi
if [ "$1 $2" = "s3 cp" ]; then
  if [[ "$3" == */releases/releases.json ]]; then
    [ -f "$STUB_DIR/releases-down" ] && { echo "Could not connect" >&2; exit 1; }
    [ -f "$STUB_DIR/releases.json" ] || { echo "fatal error: An error occurred (404) when calling the HeadObject operation" >&2; exit 1; }
    cp "$STUB_DIR/releases.json" "$4"; exit 0
  fi
  # A download to stdout is the server image's archive: it holds the image named in archive-image.
  if [ "$4" = - ]; then cat "$STUB_DIR/archive-image" 2>/dev/null || exit 1; exit 0; fi
  echo bundle > "$4"; exit 0
fi
if [ "$1 $2" = "ssm put-parameter" ]; then
  name=$4; file=$8; file=\${file#file://}
  [ -f "$STUB_DIR/param\${name//\\//_}" ] && [[ "$*" != *--overwrite ]] && exit 254
  cp "$file" "$STUB_DIR/param\${name//\\//_}"; exit 0
fi
exit 0
`,
    systemctl: `#!/usr/bin/env bash
echo "systemctl $*" >> "$STUB_LOG"
[ "$1" = is-active ] && echo active
exit 0
`,
    chown: '#!/usr/bin/env bash\nexit 0\n',
    // Test machines have no XFS to share blocks on.
    cp: '#!/usr/bin/env bash\nargs=()\nfor a; do [[ "$a" == --reflink* ]] || args+=("$a"); done\nexec /bin/cp "\${args[@]}"\n',
    mountpoint: '#!/usr/bin/env bash\nexit 1\n',
    mount: '#!/usr/bin/env bash\necho "mount $*" >> "$STUB_LOG"\n',
    'mkfs.xfs': '#!/usr/bin/env bash\nexit 0\n'
};
