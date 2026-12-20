#!/usr/bin/env bash
# Run with bash utils/lib-gateway.test.sh. Never install or stop a gateway.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/lib-gateway.sh"
work=$(mktemp -d)
unit="gateway-killmode-test-${work##*.}.service"
started=false
cleanup() {
    if $started; then systemctl --user stop "$unit" || true; fi
    rm -rf -- "$work"
}
trap cleanup EXIT

for agent in '' example; do
    file="$work/${agent:-openclaw}-gateway.service"
    HOME="$work" GW_AGENT_NAME="$agent" GW_SERVICE_FILE="$file" \
        GW_SERVICE_NAME="${agent:-openclaw}-gateway" GW_CMD_NAME="${agent:-openclaw}" \
        GW_NODE_PATH=/usr/bin/node GW_ENTRYPOINT="$work/index.js" GW_PORT=40701 \
        GW_STATE_DIR="$work/state" GW_VERSION_STRING=test GW_TOKEN='' gw_write_service_unit
    mode=$(awk '/^\[/ { service = ($0 == "[Service]") }
        service && /^KillMode=/ { print }' "$file")
    if [[ "$mode" != KillMode=control-group ]]; then
        echo "$file: expected exactly one [Service] KillMode=control-group, got $mode" >&2
        exit 1
    fi
done

# Exercise the rendered policy on a disposable unit, not the installed service.
if ! systemctl --user show-environment >/dev/null 2>&1; then
    echo 'SKIP child shutdown: no user systemd manager'
    exit 0
fi
cat > "$work/fixture.py" <<'PY'
import os
import signal
from pathlib import Path

root = Path(__file__).parent
child = os.fork()
if child == 0:
    os.setsid()  # Outside the parent's process group, still inside its cgroup.


def stop(*_):
    if child:
        os.waitpid(child, 0)  # Do not forward TERM; systemd must deliver it.
    else:
        (root / 'terminated').touch()
    os._exit(0)


signal.signal(signal.SIGTERM, stop)
(root / ('parent' if child else 'child')).write_text(str(os.getpid()))
signal.pause()
PY
systemd-run --user --collect --unit="$unit" --property="$mode" \
    --property=TimeoutStopSec=5s --property=RuntimeMaxSec=20s \
    "$(command -v python3)" "$work/fixture.py"
started=true
for ((i=0; i<100; i++)); do
    [[ -s "$work/parent" && -s "$work/child" ]] && break
    sleep 0.05
done
child=$(<"$work/child")
kill -0 "$child" "$(<"$work/parent")"
systemctl --user stop "$unit"
started=false
if [[ ! -f "$work/terminated" ]] || kill -0 "$child" 2>/dev/null; then
    echo 'Child did not handle SIGTERM and exit cleanly' >&2
    exit 1
fi
echo 'PASS: detached child handled SIGTERM and exited on service stop'
