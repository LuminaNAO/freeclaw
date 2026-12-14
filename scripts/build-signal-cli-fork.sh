#!/usr/bin/env bash
# signal-call-notes §6.8: build the signal-cli fork (upstream v0.14.10 + getGroupCallAuth +
# callMessage.opaqueMessage + departure signaling) at a pinned commit, reproducibly, and install it with a BUILD-INFO.
# A stock signal-cli answers getGroupCallAuth with -32601 and no group call is ever joined.
#
#   scripts/build-signal-cli-fork.sh --src <fork checkout> [--prefix DIR] [--commit SHA] [--verify] [--dry-run]
#
#   --src DIR     a clone of the signal-cli fork (or FREECLAW_SIGNAL_CLI_SRC). It must contain the
#                 pinned commit; the build runs in a clean detached worktree of it, never in DIR.
#   --prefix DIR  install tree (default: ${XDG_DATA_HOME:-$HOME/.local/share}/freeclaw/signal-cli/<version>-<commit10>)
#   --commit SHA  build another commit than the pin (BUILD-INFO says pinned=false)
#   --verify      build twice and fail unless every jar is byte-identical
#   --dry-run     print the plan and the BUILD-INFO fields as key=value lines; build nothing
#
# The fork's own reproducible-builds/fc-build.sh does the build and writes BUILD-INFO (name,
# version, upstreamTag, forkCommit, forkDirty, sourceDateEpoch, java, builtAt, jar.<file>=<sha256>);
# this script pins the commit and adds `pinned`.
# Config: channels.signal.cliPath = <prefix>/bin/signal-cli.
set -euo pipefail

# The pins: fc/group-call-auth-ship (de0057a5 getGroupCallAuth on v0.14.10 + the build script).
PINNED_FORK_COMMIT="0599e53d3c4133d48b30de2d2600ae16ab1ff951"
UPSTREAM_TAG="v0.14.10"

SRC="${FREECLAW_SIGNAL_CLI_SRC:-}"
PREFIX=""
COMMIT="$PINNED_FORK_COMMIT"
DRY_RUN=0
VERIFY=0
while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="${2:?--src needs a directory}"; shift 2 ;;
    --prefix) PREFIX="${2:?--prefix needs a directory}"; shift 2 ;;
    --commit) COMMIT="${2:?--commit needs a sha}"; shift 2 ;;
    --verify) VERIFY=1; shift ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,19p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-signal-cli-fork: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
  echo "build-signal-cli-fork: --commit must be a full 40-hex sha" >&2
  exit 2
fi
PINNED=true
[ "$COMMIT" = "$PINNED_FORK_COMMIT" ] || PINNED=false
VERSION="${UPSTREAM_TAG#v}"
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
PREFIX="${PREFIX:-$DATA_HOME/freeclaw/signal-cli/${VERSION}-${COMMIT:0:10}}"

echo "plan=build-signal-cli-fork"
echo "src=${SRC:-<unset>}"
echo "forkCommit=$COMMIT"
echo "pinned=$PINNED"
echo "upstreamTag=$UPSTREAM_TAG"
echo "prefix=$PREFIX"
echo "cliPath=$PREFIX/bin/signal-cli"
echo "buildInfo=$PREFIX/BUILD-INFO"
echo "buildInfoFields=name version upstreamTag forkCommit forkDirty pinned sourceDateEpoch java builtAt jar.<file>"
if [ "$DRY_RUN" = 1 ]; then
  echo "dryRun=true"
  exit 0
fi

die() { echo "build-signal-cli-fork: $*" >&2; exit 1; }
[ -n "$SRC" ] || die "--src (or FREECLAW_SIGNAL_CLI_SRC) is required: a clone of the signal-cli fork"
export GIT_DISCOVERY_ACROSS_FILESYSTEM=1
git -C "$SRC" cat-file -e "${COMMIT}^{commit}" 2>/dev/null ||
  die "$SRC does not have commit $COMMIT (fetch it first)"
git -C "$SRC" merge-base --is-ancestor "$UPSTREAM_TAG" "$COMMIT" 2>/dev/null ||
  die "$COMMIT is not on top of $UPSTREAM_TAG"
command -v java >/dev/null || die "a JDK 25 or newer is required"
[ "$PINNED" = true ] || echo "build-signal-cli-fork: warning: building $COMMIT, not the pinned commit" >&2

WORK="$(mktemp -d "${TMPDIR:-/tmp}/fc-signal-cli.XXXXXX")"
cleanup() {
  git -C "$SRC" worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT
git -C "$SRC" worktree add --detach --quiet "$WORK/tree" "$COMMIT"
[ -x "$WORK/tree/reproducible-builds/fc-build.sh" ] ||
  die "$COMMIT has no reproducible-builds/fc-build.sh"

args=(--prefix "$WORK/install")
[ "$VERIFY" = 1 ] && args+=(--verify)
"$WORK/tree/reproducible-builds/fc-build.sh" "${args[@]}"
grep -q "^forkCommit=$COMMIT$" "$WORK/install/BUILD-INFO" || die "BUILD-INFO names another commit"
echo "pinned=$PINNED" >>"$WORK/install/BUILD-INFO"

mkdir -p "$(dirname "$PREFIX")"
rm -rf "$PREFIX.new"
cp -a "$WORK/install" "$PREFIX.new"
rm -rf "$PREFIX"
mv "$PREFIX.new" "$PREFIX"
echo "build-signal-cli-fork: installed $PREFIX"
grep -v '^jar\.' "$PREFIX/BUILD-INFO"
