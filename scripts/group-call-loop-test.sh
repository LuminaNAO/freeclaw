#!/usr/bin/env bash
# Group call notes: closed live loop test, no human (signal-call-notes §6.5/§6.10).
#
# Runs N real group calls in a test group and passes only when every run passes:
#   1. the note-taker joins within 15 s of the group call update;
#   2. its media keys arrive and audio is decrypted for every speaker (its log, when readable);
#   3. the agent posts a cleaned text file with a one-line caption after the call;
#   4. every spoken sentence is in that file (>= 80% of the words, fuzzy) on a line labelled
#      with the right speaker, including the final sentence, with no transcriber noise;
#   5. a different account peeks the note-taker gone within 5 s of its departure update.
#
# The speakers are real test accounts on this host. Each one needs the signal-cli FORK (with the
# test caller commands sendCallMessage / sendGroupCallUpdate) serving its account on a TEST
# socket. When an account's normal daemon owns the account, stop it for the run with
# LOOP_STOP_<i> and ALWAYS start it again with LOOP_START_<i> (this script does that on exit,
# also on failure, and checks it with LOOP_CHECK_<i>).
#
# Usage:
#   scripts/group-call-loop-test.sh [runs=3]
# Environment (see the operator notes for the values on the test host):
#   LOOP_GROUP_ID            the test group's id (base64)
#   LOOP_NOTE_TAKER_ACI      the note-taker account's ACI
#   LOOP_NOTE_TAKER_LOG      optional: the note-taker gateway's log file (keys/decrypt/leave checks)
#   LOOP_CALLER_BIN          signal-group-call-caller (the call tunnel repo's test-only binary)
#   LOOP_FORK_CLI            the fork's bin/signal-cli
#   LOOP_SPEAKER_<i>         for i = 0.. : "label|account|aci|config-dir|socket" (speaker 0 starts the call)
#   LOOP_LINES_<i>           that speaker's sentences, separated by "|"
#   LOOP_STOP_<i>, LOOP_START_<i>, LOOP_CHECK_<i>   optional commands around the run (see above)
#   LOOP_MAX_MINUTES        optional: match callNotes.maxMinutes (use 1 for a short test);
#                           keep speaker 0 joined for the removal peek instead of testing empty.
#   LOOP_OUT                 where run logs go (default: a new temp directory)
set -euo pipefail

RUNS="${1:-3}"
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
OUT="${LOOP_OUT:-$(mktemp -d -t group-call-loop-XXXXXX)}"
: "${LOOP_GROUP_ID:?}" "${LOOP_NOTE_TAKER_ACI:?}" "${LOOP_CALLER_BIN:?}" "${LOOP_FORK_CLI:?}"

speakers=()
for i in 0 1 2 3; do
	var="LOOP_SPEAKER_$i"
	[ -n "${!var:-}" ] && speakers+=("$i")
done
[ "${#speakers[@]}" -ge 1 ] || { echo "group-call-loop: set LOOP_SPEAKER_0" >&2; exit 2; }

daemons=()
restore() {
	local rc=$?
	for pid in "${daemons[@]:-}"; do
		[ -n "$pid" ] && kill "$pid" 2>/dev/null || true
	done
	for pid in "${daemons[@]:-}"; do
		[ -n "$pid" ] && wait "$pid" 2>/dev/null || true
	done
	for i in "${speakers[@]}"; do
		local start="LOOP_START_$i" check="LOOP_CHECK_$i"
		if [ -n "${!start:-}" ]; then
			echo "group-call-loop: restoring speaker $i's normal daemon"
			bash -c "${!start}" || echo "group-call-loop: RESTORE FAILED for speaker $i" >&2
			if [ -n "${!check:-}" ]; then
				for _ in 1 2 3 4 5 6 7 8 9 10; do
					bash -c "${!check}" >/dev/null 2>&1 && break
					sleep 2
				done
				bash -c "${!check}" || echo "group-call-loop: speaker $i's daemon is NOT active" >&2
			fi
		fi
	done
	exit "$rc"
}
trap restore EXIT INT TERM

json_speakers="["
for i in "${speakers[@]}"; do
	var="LOOP_SPEAKER_$i" lines="LOOP_LINES_$i" stop="LOOP_STOP_$i"
	IFS='|' read -r label account aci config socket <<<"${!var}"
	if [ -n "${!stop:-}" ]; then
		echo "group-call-loop: stopping speaker $i's normal daemon for the run"
		bash -c "${!stop}"
	fi
	rm -f "$socket"
	"$LOOP_FORK_CLI" --config "$config" -a "$account" daemon --socket "$socket" \
		--receive-mode on-start --no-receive-stdout >"$OUT/daemon-$i.log" 2>&1 &
	daemons+=("$!")
	for _ in $(seq 1 90); do
		[ -S "$socket" ] && break
		sleep 1
	done
	[ -S "$socket" ] || { echo "group-call-loop: speaker $i's test daemon did not start" >&2; exit 1; }
	sentences=$(node -e 'console.log(JSON.stringify(process.argv[1].split("|").map(s=>s.trim()).filter(Boolean)))' "${!lines}")
	json_speakers+=$(node -e 'const [l,a,u,s,x]=process.argv.slice(1);console.log(JSON.stringify({label:l,account:a,aci:u.toLowerCase(),socket:s,lines:JSON.parse(x)}))' \
		"$label" "$account" "$aci" "$socket" "$sentences"),
done
json_speakers="${json_speakers%,}]"

pass=0
for run in $(seq 1 "$RUNS"); do
	dir="$OUT/run-$run"
	mkdir -p "$dir"
	echo "=== run $run/$RUNS ($dir)"
	if LOOP_SPEAKERS="$json_speakers" LOOP_OUT_DIR="$dir" node "$HERE/group-call-loop-test.mjs"; then
		pass=$((pass + 1))
		echo "=== run $run: PASS"
	else
		echo "=== run $run: FAIL"
		break
	fi
	# Let the note-taker finish and the call era close before the next run.
	[ "$run" -lt "$RUNS" ] && sleep 30
done
echo "group-call-loop: $pass/$RUNS passed in a row; logs in $OUT"
[ "$pass" -eq "$RUNS" ]
