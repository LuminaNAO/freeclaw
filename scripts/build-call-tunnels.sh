#!/usr/bin/env bash
# signal-call-notes §6.8: build signal-call-tunnel and signal-group-call-tunnel from the call
# tunnel repo at a pinned commit, on RingRTC v2.76.0, and install them with a BUILD-INFO.
# Never a hand-copied binary again.
#
#   scripts/build-call-tunnels.sh --src <tunnel repo checkout> [--prefix DIR] [--commit SHA] [--dry-run]
#
#   --src DIR     a clone of the call tunnel repo (or FREECLAW_CALL_TUNNEL_SRC). It must contain the
#                 pinned commit; the build runs in a clean detached worktree of it, never in DIR.
#   --prefix DIR  install tree (default: ${XDG_DATA_HOME:-$HOME/.local/share}/freeclaw/call-tunnels/<commit12>)
#   --commit SHA  build another commit than the pin (BUILD-INFO says pinned=false)
#   --dry-run     print the plan and the BUILD-INFO fields as key=value lines; build nothing
#
# Install tree: bin/signal-call-tunnel, bin/signal-group-call-tunnel, BUILD-INFO.
# BUILD-INFO (key=value): name, tunnelCommit, pinned, ringrtcTag, ringrtcCommit, webrtcVersion,
# webrtcArtifact, webrtcArtifactSha256, rustc, builtAt, sha256.signal-call-tunnel,
# sha256.signal-group-call-tunnel.
# Config: channels.signal.callNotes.tunnelBin = <prefix>/bin/signal-call-tunnel,
#         channels.signal.callNotes.groupTunnelBin = <prefix>/bin/signal-group-call-tunnel.
set -euo pipefail

# The pins. The tunnel commit is fc/group-call-speakers (group tunnel + ICE device fix + speaker
# attribution); RingRTC is the submodule at that commit and must be exactly v2.76.0.
PINNED_TUNNEL_COMMIT="8005e57ee971597f388459205fc085c48180a354"
RINGRTC_TAG="v2.76.0"
RINGRTC_COMMIT="a9c4d571d4f962b69ae33af27df0077c14ee6d8a"
BINARIES=(signal-call-tunnel signal-group-call-tunnel)

SRC="${FREECLAW_CALL_TUNNEL_SRC:-}"
PREFIX=""
COMMIT="$PINNED_TUNNEL_COMMIT"
DRY_RUN=0
while [ $# -gt 0 ]; do
  case "$1" in
    --src) SRC="${2:?--src needs a directory}"; shift 2 ;;
    --prefix) PREFIX="${2:?--prefix needs a directory}"; shift 2 ;;
    --commit) COMMIT="${2:?--commit needs a sha}"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    -h|--help) sed -n '2,21p' "$0" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "build-call-tunnels: unknown argument: $1" >&2; exit 2 ;;
  esac
done

if ! [[ "$COMMIT" =~ ^[0-9a-f]{40}$ ]]; then
  echo "build-call-tunnels: --commit must be a full 40-hex sha" >&2
  exit 2
fi
PINNED=true
[ "$COMMIT" = "$PINNED_TUNNEL_COMMIT" ] || PINNED=false
DATA_HOME="${XDG_DATA_HOME:-$HOME/.local/share}"
CACHE_HOME="${XDG_CACHE_HOME:-$HOME/.cache}"
PREFIX="${PREFIX:-$DATA_HOME/freeclaw/call-tunnels/${COMMIT:0:12}}"
# Cargo's target dir and the WebRTC artifact are cached per user, so a rebuild is incremental and
# the ~16 MB WebRTC download happens once (it is checked against RingRTC's pinned sha256 each time).
CACHE="$CACHE_HOME/freeclaw/call-tunnels-build"

echo "plan=build-call-tunnels"
echo "src=${SRC:-<unset>}"
echo "tunnelCommit=$COMMIT"
echo "pinned=$PINNED"
echo "ringrtcTag=$RINGRTC_TAG"
echo "ringrtcCommit=$RINGRTC_COMMIT"
echo "prefix=$PREFIX"
echo "cache=$CACHE"
echo "tunnelBin=$PREFIX/bin/signal-call-tunnel"
echo "groupTunnelBin=$PREFIX/bin/signal-group-call-tunnel"
echo "buildInfo=$PREFIX/BUILD-INFO"
echo "buildInfoFields=name tunnelCommit pinned ringrtcTag ringrtcCommit webrtcVersion webrtcArtifact webrtcArtifactSha256 rustc builtAt sha256.signal-call-tunnel sha256.signal-group-call-tunnel"
if [ "$DRY_RUN" = 1 ]; then
  echo "dryRun=true"
  exit 0
fi

die() { echo "build-call-tunnels: $*" >&2; exit 1; }
[ -n "$SRC" ] || die "--src (or FREECLAW_CALL_TUNNEL_SRC) is required: a clone of the call tunnel repo"
export GIT_DISCOVERY_ACROSS_FILESYSTEM=1
git -C "$SRC" cat-file -e "${COMMIT}^{commit}" 2>/dev/null ||
  die "$SRC does not have commit $COMMIT (fetch it first)"
command -v cargo >/dev/null || die "cargo is required"
[ "$PINNED" = true ] || echo "build-call-tunnels: warning: building $COMMIT, not the pinned commit" >&2

WORK="$(mktemp -d "${TMPDIR:-/tmp}/fc-call-tunnels.XXXXXX")"
cleanup() {
  git -C "$SRC" worktree remove --force "$WORK/tree" >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

git -C "$SRC" worktree add --detach --quiet "$WORK/tree" "$COMMIT"
TREE="$WORK/tree"

# RingRTC: the submodule at the pinned commit. Reuse the source clone's objects when it has them.
SUB_COMMIT="$(git -C "$TREE" rev-parse "HEAD:third-party/ringrtc")"
[ "$SUB_COMMIT" = "$RINGRTC_COMMIT" ] ||
  die "the tunnel commit pins RingRTC $SUB_COMMIT, expected $RINGRTC_TAG ($RINGRTC_COMMIT)"
SRC_RINGRTC_GIT="$(git -C "$SRC/third-party/ringrtc" rev-parse --absolute-git-dir 2>/dev/null || true)"
rmdir "$TREE/third-party/ringrtc" 2>/dev/null || true
if [ -n "$SRC_RINGRTC_GIT" ] && git -C "$SRC_RINGRTC_GIT" cat-file -e "${RINGRTC_COMMIT}^{commit}" 2>/dev/null; then
  git clone --quiet --shared --no-checkout "$SRC_RINGRTC_GIT" "$TREE/third-party/ringrtc"
else
  url="$(git -C "$TREE" config -f .gitmodules submodule.third-party/ringrtc.url)"
  git clone --quiet --no-checkout "$url" "$TREE/third-party/ringrtc"
fi
git -C "$TREE/third-party/ringrtc" -c advice.detachedHead=false checkout --quiet "$RINGRTC_COMMIT"
tag_commit="$(git -C "$TREE/third-party/ringrtc" rev-parse "${RINGRTC_TAG}^{commit}" 2>/dev/null || true)"
[ "$tag_commit" = "$RINGRTC_COMMIT" ] || die "RingRTC $RINGRTC_TAG is not $RINGRTC_COMMIT here (got '${tag_commit:-none}')"

RINGRTC="$TREE/third-party/ringrtc"
WEBRTC_VERSION="$(sed -n 's/^webrtc.version=//p' "$RINGRTC/config/version.properties")"
case "$(uname -s)-$(uname -m)" in
  Linux-x86_64) PLATFORM=linux-x64 ;;
  Linux-aarch64) PLATFORM=linux-arm64 ;;
  Darwin-x86_64) PLATFORM=mac-x64 ;;
  Darwin-arm64) PLATFORM=mac-arm64 ;;
  *) die "unsupported platform $(uname -s)-$(uname -m)" ;;
esac
EXPECTED_WEBRTC_SHA="$(python3 -c 'import json,sys; print(json.load(open(sys.argv[1]))[sys.argv[2]])' \
  "$RINGRTC/config/webrtc_artifact_checksums.json" "$PLATFORM")"
WEBRTC_ARTIFACT="webrtc-${WEBRTC_VERSION}-${PLATFORM}-release.tar.bz2"
mkdir -p "$CACHE/webrtc" "$CACHE/target"

echo "build-call-tunnels: building $COMMIT on RingRTC $RINGRTC_TAG (WebRTC $WEBRTC_VERSION, $PLATFORM)"
(
  cd "$TREE/signal-call-tunnel"
  OUTPUT_DIR="$CACHE/webrtc" CARGO_TARGET_DIR="$CACHE/target" \
    cargo build --release --locked --bins
)

ARTIFACT_PATH="$CACHE/webrtc/$WEBRTC_ARTIFACT"
[ -f "$ARTIFACT_PATH" ] || die "the WebRTC artifact $WEBRTC_ARTIFACT is missing after the build"
WEBRTC_SHA="$(sha256sum "$ARTIFACT_PATH" | cut -d' ' -f1)"
[ "$WEBRTC_SHA" = "$EXPECTED_WEBRTC_SHA" ] ||
  die "WebRTC artifact sha256 $WEBRTC_SHA does not match RingRTC's pin $EXPECTED_WEBRTC_SHA"

STAGE="$WORK/install"
mkdir -p "$STAGE/bin"
for bin in "${BINARIES[@]}"; do
  install -m 0755 "$CACHE/target/release/$bin" "$STAGE/bin/$bin"
done
{
  echo "name=freeclaw-call-tunnels"
  echo "tunnelCommit=$COMMIT"
  echo "pinned=$PINNED"
  echo "ringrtcTag=$RINGRTC_TAG"
  echo "ringrtcCommit=$RINGRTC_COMMIT"
  echo "webrtcVersion=$WEBRTC_VERSION"
  echo "webrtcArtifact=$WEBRTC_ARTIFACT"
  echo "webrtcArtifactSha256=$WEBRTC_SHA"
  echo "rustc=$(rustc --version)"
  echo "builtAt=$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  for bin in "${BINARIES[@]}"; do
    echo "sha256.$bin=$(sha256sum "$STAGE/bin/$bin" | cut -d' ' -f1)"
  done
} >"$STAGE/BUILD-INFO"
[ -f "$TREE/LICENSE" ] && install -m 0644 "$TREE/LICENSE" "$STAGE/LICENSE"
[ -f "$RINGRTC/LICENSE" ] && install -m 0644 "$RINGRTC/LICENSE" "$STAGE/LICENSE.ringrtc"

# Replace an older tree of the same commit in one step.
mkdir -p "$(dirname "$PREFIX")"
rm -rf "$PREFIX.new"
cp -a "$STAGE" "$PREFIX.new"
rm -rf "$PREFIX"
mv "$PREFIX.new" "$PREFIX"
echo "build-call-tunnels: installed $PREFIX"
cat "$PREFIX/BUILD-INFO"
