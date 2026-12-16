#!/usr/bin/env bash
# The hosted runner checks reviewed source in an environment without secrets or egress.
set -euo pipefail

[[ "$#" == 1 && ( "$1" == build || "$1" == preview ) ]]
mode=$1
here=$(cd -- "$(dirname -- "$0")" && pwd -P)
tmp=$(realpath -e -- "$RUNNER_TEMP")
source=$(realpath -e -- "$tmp/axiom-static-source")
[[ "$source" == "$tmp/axiom-static-source" && ! -e "$source/.git" ]]
uid=$(id -u)
gid=$(id -g)
[[ "$uid" -ne 0 ]]
state="$tmp/axiom-offline-$mode"
mkdir -p -- "$state/home" "$state/tmp"
network=$(readlink /proc/self/ns/net)
pidns=$(readlink /proc/self/ns/pid)
runtime_path="$(dirname -- "$(command -v bun)"):$(dirname -- "$(command -v node)"):/usr/sbin:/usr/bin:/bin"
setup=(
  "PATH=$runtime_path"
  "HOME=$state/home"
  "TMPDIR=$state/tmp"
  "LC_ALL=C.UTF-8"
  "TZ=Europe/Moscow"
  "CI=1"
  "ASTRO_TELEMETRY_DISABLED=1"
  "AXIOM_SITE_RELEASE_TAG=$AXIOM_SITE_RELEASE_TAG"
  "AXIOM_SITE_RELEASE_DATE=$AXIOM_SITE_RELEASE_DATE"
  "AXIOM_SITE_RELEASE_SNAPSHOT=$tmp/axiom-release-notes.json"
  "PLAYWRIGHT_BROWSERS_PATH=$tmp/axiom-browser-binaries"
  "AXIOM_PLAYWRIGHT_MODULE=$tmp/axiom-browser/node_modules/playwright"
)
cd -- "$source/web/site"

# No retry outside the namespace. The namespace also hides runner process
# environments; discard credentials, elevated groups and new privileges.
sudo -n -- /usr/bin/unshare --net --pid --fork --mount-proc -- \
  /usr/bin/setpriv --reuid="$uid" --regid="$gid" --clear-groups --no-new-privs \
  /usr/bin/env -i "${setup[@]}" /bin/bash --noprofile --norc -c '
    set -euo pipefail
    [[ "$(id -u)" -ne 0 ]]
    [[ "$(readlink /proc/self/ns/net)" != "$2" && "$(readlink /proc/self/ns/pid)" != "$3" ]]
    [[ "$(ip -o link show | wc -l)" -eq 1 ]]
    [[ "$(awk "/^NoNewPrivs:/ { print \$2 }" /proc/self/status)" == 1 ]]
    if env | cut -d= -f1 | grep -Eq "(^|_)(TOKEN|SECRET|PASSWORD|API_KEY)($|_)"; then
      echo "Credential variable present: refuse dry build." >&2
      exit 1
    fi
    echo "Verified isolated network and PID namespaces; clean environment, no elevated privileges."
    if [[ "$1" == build ]]; then
      bun run check
      bun run test
      bun run build
    else
      node "$4/smoke.mjs" preview dist "$5/site-artifact/proof.json" "$5/axiom-release-assets.json"
    fi
  ' bash "$mode" "$network" "$pidns" "$here" "$tmp"
