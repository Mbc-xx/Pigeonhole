#!/bin/bash
# Builds the disk image for Apple silicon on this Mac and adds it to the draft
# release: for when GitHub has no free Mac machine for the "macOS build" workflow.
#
#   scripts/release-macos.sh            builds, checks and uploads
#   scripts/release-macos.sh --no-upload   builds and checks only
#
# It builds what is on GitHub's main, in a folder of its own: changes here are
# neither used nor touched. It never publishes the release.
#
# The application ids of the sign-ins come from the KANBANMAIL_* variables or,
# when they are not set, from the Pigeonhole installed on this Mac. They are
# never shown or saved.
set -euo pipefail

REPO=Mbc-xx/Pigeonhole
INSTALLED=${PIGEONHOLE_APP:-/Applications/Pigeonhole.app}
upload=yes
case "${1:-}" in
  "") ;;
  --no-upload) upload=no ;;
  *) echo "usage: $0 [--no-upload]" >&2; exit 2 ;;
esac

say() { printf '\n==> %s\n' "$*"; }
fail() { printf '\nStopped: %s\n' "$*" >&2; exit 1; }

[ "$(uname -s)" = Darwin ] && [ "$(uname -m)" = arm64 ] || fail "this needs a Mac with Apple silicon"
[ -f "$HOME/.cargo/env" ] && . "$HOME/.cargo/env"
for tool in git cargo node npm codesign hdiutil; do
  command -v "$tool" >/dev/null || fail "$tool is not installed"
done

# --- the application ids ---

# The only text matching pattern $1 in the installed app; nothing when there is
# none, or more than one to choose from.
from_installed() {
  local found
  found=$(LC_ALL=C grep -aoE "$1" "$INSTALLED/Contents/MacOS/kanbanmail" 2>/dev/null | sort -u || true)
  [ "$(printf '%s\n' "$found" | wc -l)" -eq 1 ] && printf '%s' "$found"
  return 0
}
need() {
  local name=$1 pattern=$2 value
  value=${!name:-}
  [ -n "$value" ] || value=$(from_installed "$pattern")
  [ -n "$value" ] || fail "$name is not set, and it was not found in $INSTALLED"
  export "$name=$value"
}
need KANBANMAIL_MICROSOFT_CLIENT_ID '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}'
need KANBANMAIL_GOOGLE_CLIENT_ID '[0-9]{10,13}-[a-z0-9]{32}\.apps\.googleusercontent\.com'
need KANBANMAIL_GOOGLE_CLIENT_SECRET 'GOCSPX-[A-Za-z0-9_-]{28}'
say "The three application ids are ready"

# --- what to build ---

root=$(git rev-parse --show-toplevel 2>/dev/null) || fail "run it inside the Pigeonhole folder"
cd "$root"
# By address: the remotes of this folder may have other names.
git fetch --quiet --no-tags "https://github.com/$REPO.git" main || fail "GitHub could not be reached"
commit=$(git rev-parse FETCH_HEAD)
version=$(git show "$commit:app/package.json" | node -p 'JSON.parse(require("fs").readFileSync(0, "utf8")).version')
name="Pigeonhole_${version}_aarch64.dmg"

# Before the long part: is there a draft waiting for this file?
if [ "$upload" = yes ]; then
  command -v gh >/dev/null || fail "gh is not installed"
  release=$(gh release view "v$version" -R "$REPO" --json isDraft,assets -q '"\(.isDraft) \([.assets[].name] | join(" "))"') ||
    fail "no release v$version is visible: check that gh uses the account that owns $REPO (gh auth status)"
  case "$release" in
    true*) ;;
    *) fail "v$version is already published" ;;
  esac
  case " $release " in
    *" $name "*) fail "the draft already has $name" ;;
  esac
fi

work=$(mktemp -d "${TMPDIR:-/tmp}/pigeonhole-release.XXXXXX")
mounted=no
cleanup() {
  cd "$root"
  [ "$mounted" = no ] || hdiutil detach -quiet -force "$work/dmg" || true
  git -C "$root" worktree remove --force "$work/source" 2>/dev/null || true
  rm -rf "$work"
}
trap cleanup EXIT

say "Building Pigeonhole $version from $(git rev-parse --short "$commit")"
git worktree add --quiet --detach "$work/source" "$commit"
# The usual target folder, so what is already compiled is used again.
export CARGO_TARGET_DIR="$root/target"
dmg="$CARGO_TARGET_DIR/release/bundle/dmg/$name"
rm -f "$dmg"
cd "$work/source/app"
npm ci --no-audit --no-fund
cargo test -q --workspace --locked

# While the image is made, Finder or Spotlight may keep its working copy busy:
# "couldn't unmount". That copy (rw.<number>.….dmg) then stays mounted.
release_working_copies() {
  hdiutil info 2>/dev/null |
    awk -v dir="$CARGO_TARGET_DIR/" '
      /^image-path/ { ours = index($0, dir) && $0 ~ /\/rw\.[0-9]+\./ }
      ours && $1 ~ /^\/dev\/disk[0-9]+$/ { print $1 }' |
    while read -r disk; do hdiutil detach -quiet -force "$disk" || true; done
  rm -f "$CARGO_TARGET_DIR"/release/bundle/*/rw.*.dmg
}
release_working_copies
if ! npx tauri build --bundles app,dmg; then
  say "The disk image was not completed: trying again"
  release_working_copies
  sleep 5
  if ! npx tauri build --bundles app,dmg; then
    # With CI set Finder does not arrange the icons, and nothing keeps it busy.
    say "Trying once more, without arranging the icons in the window"
    release_working_copies
    sleep 5
    CI=true npx tauri build --bundles app,dmg
  fi
fi
[ -f "$dmg" ] || fail "the build did not make $name"

# --- what a user would only find out after installing it ---

say "Checking the app in the disk image"
mkdir "$work/dmg"
hdiutil attach -quiet -nobrowse -readonly -mountpoint "$work/dmg" "$dmg"
mounted=yes
app="$work/dmg/Pigeonhole.app"
codesign --verify --deep --strict "$app" || fail "the signature is not valid"
[ "$(/usr/libexec/PlistBuddy -c 'Print :CFBundleShortVersionString' "$app/Contents/Info.plist")" = "$version" ] ||
  fail "the app is not version $version"
[ "$(lipo -archs "$app/Contents/MacOS/kanbanmail")" = arm64 ] || fail "the app is not for Apple silicon"
for id in KANBANMAIL_MICROSOFT_CLIENT_ID KANBANMAIL_GOOGLE_CLIENT_ID KANBANMAIL_GOOGLE_CLIENT_SECRET; do
  # The value goes in through a pipe: arguments are visible to other programs.
  printf '%s' "${!id}" | LC_ALL=C grep -qaF -f - "$app/Contents/MacOS/kanbanmail" || fail "$id is not in the app"
done
hdiutil detach -quiet "$work/dmg"
mounted=no

if [ "$upload" = no ]; then
  say "Ready, not uploaded: $dmg"
  exit 0
fi
gh release upload "v$version" "$dmg" -R "$REPO"
say "$name is in the draft release v$version. The release is not published yet."
