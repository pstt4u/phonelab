#!/bin/bash
# Rebuilds WebDriverAgent with the signing set up in Xcode and installs it on the iPhone again.
# Arguments: <iPhone UDID> [Apple team ID] [WebDriverAgent bundle ID]
# Or: --restore "" <WebDriverAgent bundle ID>, only to put back the profiles that a killed run set aside.
DIR="$(cd "$(dirname "$0")" && pwd)"
UDID="$1"
TEAM="$2"
BUNDLE="$3"

PROFILES="$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
KEPT="$DIR/run/wda-profiles" # server.js reads the date from here too
BEFORE="$KEPT/before" # the names of all the profiles in the folder before this run
ASIDE=""

# The profiles that Xcode made for WebDriverAgent. Nobody else's, and none made by hand.
our_profiles() {
  [ -n "$BUNDLE" ] || return 0
  local file plist id
  for file in "$PROFILES"/*.mobileprovision; do
    [ -f "$file" ] || continue
    plist="$(security cms -D -i "$file" 2>/dev/null)"
    [ "$(plutil -extract IsXcodeManaged raw -o - - <<< "$plist" 2>/dev/null)" = "true" ] || continue
    id="$(plutil -extract Entitlements.application-identifier raw -o - - <<< "$plist" 2>/dev/null)"
    id="${id#*.}" # without the team
    if [ "$id" = "$BUNDLE" ] || [ "$id" = "$BUNDLE.xctrunner" ]; then echo "$file"; fi
  done
}

# A profile that is not on the list came with a build that did not reach the iPhone: it would show a wrong date.
# Only a sure "not on the list" (1) deletes: grep answers 2 if it cannot read the list.
drop_new() {
  local file
  [ -f "$BEFORE" ] || return 0
  our_profiles | while IFS= read -r file; do
    grep -Fxq -- "$(basename "$file")" "$BEFORE"
    [ $? -eq 1 ] && rm -f "$file"
  done
}

# Back to how it was.
put_back() {
  drop_new
  move_back && rm -f "$BEFORE" "$BEFORE.tmp"
  rmdir "$KEPT" 2>/dev/null
  return 0
}

move_back() {
  local file
  for file in "$KEPT"/*.mobileprovision; do
    [ -f "$file" ] || continue
    mv -f "$file" "$PROFILES/" || return 1
  done
}

# Xcode signs with a profile that is still valid, and the date stays. Without one it asks Apple for a new one.
set_aside() {
  local file files
  [ -n "$BUNDLE" ] || return 0
  mkdir -p "$KEPT" || return 0
  { [ ! -d "$PROFILES" ] || ls "$PROFILES"; } > "$BEFORE.tmp" && mv -f "$BEFORE.tmp" "$BEFORE" || return 0
  files="$(our_profiles)"
  [ -n "$files" ] || return 0
  while IFS= read -r file; do
    mv "$file" "$KEPT/" || return 0
    ASIDE=1
  done <<< "$files"
}

# What a killed run left. The server asks for this alone when it starts.
trap 'trap "" INT TERM HUP; put_back' EXIT
trap 'exit 130' INT TERM HUP
if [ "$1" = "--restore" ]; then exit 0; fi
put_back

PROJECT="$(find "$HOME/.appium" -maxdepth 8 -name WebDriverAgent.xcodeproj -type d 2>/dev/null | head -1)"
if [ -z "$PROJECT" ]; then
  echo "WebDriverAgent project not found under ~/.appium. Run install.command again."
  exit 1
fi
echo "Project: $PROJECT"
echo "iPhone: $UDID"
[ -n "$TEAM" ] && echo "Team: $TEAM"

# The project signs with the id it holds. If that is not ours, a copy gets ours: the one under ~/.appium stays as it is.
if [ -n "$BUNDLE" ] && [ -f "$PROJECT/project.pbxproj" ] && ! grep -Fq -- "$BUNDLE" "$PROJECT/project.pbxproj"; then
  COPY="$DIR/run/wda-project"
  rm -rf "$COPY"
  mkdir -p "$DIR/run" && cp -R "$(dirname "$PROJECT")" "$COPY" || exit 1
  PROJECT="$COPY/WebDriverAgent.xcodeproj"
  "${NODE_BIN:-node}" "$DIR/lib/wda-project.js" "$PROJECT/project.pbxproj" "$BUNDLE" || { echo "Could not set the id of the helper app."; exit 1; }
  echo "Project copy with the id $BUNDLE"
fi

BUILD="$DIR/run/wda-build"
TEAM_ARGS=()
[ -n "$TEAM" ] && TEAM_ARGS=(DEVELOPMENT_TEAM="$TEAM")

# The first time the iPhone may be new to the team. WDA_FIRST comes from the page server.
FIRST_ARGS=()
[ -n "$WDA_FIRST" ] && FIRST_ARGS=(-allowProvisioningDeviceRegistration)

# The log is shown on the page: no mail of an Apple ID in it.
no_mail() { LC_ALL=C sed -l -E 's/[^[:space:]"(:]+@[^[:space:]"):]+/…/g'; }

build() {
  echo ""
  echo "Building (1–3 minutes)…"
  xcodebuild -project "$PROJECT" -scheme WebDriverAgentRunner -destination "id=$UDID" \
    -derivedDataPath "$BUILD" -allowProvisioningUpdates "${FIRST_ARGS[@]}" "${TEAM_ARGS[@]}" build-for-testing 2> >(no_mail >&2) \
    | grep -E "error:|warning: .*sign|Signing Identity:|Provisioning Profile:|errSec|Command .* failed|\*\* " | no_mail
  return "${PIPESTATUS[0]}"
}

set_aside

if ! build; then
  if [ -z "$ASIDE" ]; then
    echo "Build failed."
    exit 2
  fi
  echo ""
  echo "No build with a new signature. Trying with the old one…"
  drop_new # the old one signs now, and its date is the right one
  move_back
  if ! build; then
    echo "Build failed."
    exit 2
  fi
fi

APP="$(find "$BUILD/Build/Products" -maxdepth 2 -name 'WebDriverAgentRunner-Runner.app' -type d | head -1)"
if [ -z "$APP" ]; then
  echo "Built app not found in $BUILD."
  exit 3
fi

echo ""
echo "Installing on the iPhone…"
xcrun devicectl device install app --device "$UDID" "$APP" || exit 4
rm -f "$BEFORE" # first: from here on the new profile is the right one
rm -rf "$KEPT"
