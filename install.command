#!/bin/zsh
# PhoneLab installer: double-click it in Finder.
source ~/.zprofile 2>/dev/null
source ~/.zshrc 2>/dev/null
cd "$(dirname "$0")" || exit 1
DIR="$(pwd)"
PORT=4800
APP="$HOME/Applications/PhoneLab.app"
OLD_APP="$HOME/Applications/Phone Lab.app" # the name of before

echo ""
echo "=== PhoneLab install ==="
echo ""

if ! command -v node >/dev/null 2>&1; then
  echo "Node.js is not installed. Install the LTS version from https://nodejs.org and run this installer again."
  read -k 1 "?Press any key to close..."; exit 1
fi
echo "Node.js $(node -v) found."

if ! command -v appium >/dev/null 2>&1; then
  echo "Installing Appium..."
  npm install -g appium || { echo "npm failed. If it says EACCES, run: sudo chown -R \$(whoami) ~/.npm  and try again."; read -k 1 "?Press any key to close..."; exit 1; }
fi
echo "Appium $(appium -v) found."

if ! appium driver list --installed 2>&1 | grep -q xcuitest; then
  echo "Installing the iPhone driver (xcuitest)..."
  appium driver install xcuitest || exit 1
fi
if ! appium plugin list --installed 2>&1 | grep -q inspector; then
  echo "Installing Appium Inspector..."
  appium plugin install inspector || exit 1
fi
if ! appium driver list --installed 2>&1 | grep -q uiautomator2; then
  echo "Installing the Android driver (uiautomator2)..."
  appium driver install uiautomator2 || echo "Could not install the Android driver. iPhone still works."
fi
echo "Drivers and Inspector are installed."

# There, and able to start: after an update of a library a tool may be there and die at once.
starts() { command -v "$1" >/dev/null 2>&1 && { "$1" -h >/dev/null 2>&1; [ $? -lt 126 ]; }; }
if ! starts iproxy || ! starts idevicesyslog; then
  if command -v brew >/dev/null 2>&1; then
    echo "Installing the iPhone tools (libimobiledevice)..."
    HOW=install
    if command -v iproxy >/dev/null 2>&1 || command -v idevicesyslog >/dev/null 2>&1; then HOW=reinstall; fi # there, but broken
    { brew install libimobiledevice libusbmuxd && { [ $HOW = install ] || brew reinstall libimobiledevice libusbmuxd; }; } || echo "Could not install them. The iPhone needs them; Android still works."
  else
    echo "Homebrew is not installed, and the iPhone needs it (Android works without it). Install it from https://brew.sh and run install.command again."
  fi
fi

ADB_BIN="$(command -v adb)"
[ -z "$ADB_BIN" ] && [ -x "$HOME/Library/Android/sdk/platform-tools/adb" ] && ADB_BIN="$HOME/Library/Android/sdk/platform-tools/adb"
if [ -z "$ADB_BIN" ]; then
  echo ""
  read "ANS?Set up Android too? It installs adb with Homebrew. [y/N] "
  if [[ "$ANS" == [yY]* ]]; then
    if command -v brew >/dev/null 2>&1; then
      brew install --cask android-platform-tools && ADB_BIN="$(command -v adb)"
    else
      echo "Homebrew is not installed. Install it from https://brew.sh and run install.command again."
    fi
  fi
fi
ANDROID_HOME_DIR=""
if [ -n "$ADB_BIN" ]; then
  ADB_REAL="$(node -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$ADB_BIN")"
  ANDROID_HOME_DIR="$(dirname "$(dirname "$ADB_REAL")")"
  echo "adb found: $ADB_REAL"
fi
JAVA_HOME_DIR="$(/usr/libexec/java_home 2>/dev/null)"
if [ -n "$ADB_BIN" ] && [ -z "$JAVA_HOME_DIR" ]; then
  echo "Java is not installed. Android mostly works without it; if Appium asks for JAVA_HOME, run: brew install --cask temurin"
fi

NODE_BIN="$(command -v node)"
APPIUM_JS="$("$NODE_BIN" -e 'console.log(require("fs").realpathSync(process.argv[1]))' "$(command -v appium)")"

WDA=""
if [ -f config.json ]; then
  WDA="$("$NODE_BIN" -e 'try{console.log(require("./config.json").wdaBundleId||"")}catch(e){}')"
fi
echo ""
if [ -n "$WDA" ]; then
  echo "WebDriverAgent bundle ID: $WDA (press Enter to keep it)"
fi
read "INPUT?WebDriverAgent bundle ID from Xcode (e.g. com.yourname.WebDriverAgentRunner): "
[ -n "$INPUT" ] && WDA="$INPUT"
if [ -z "$WDA" ]; then
  echo ""
  echo "No bundle ID yet. Opening the WebDriverAgent project in Xcode..."
  echo "Sign it as described in the PhoneLab guide (step 4), then run install.command again."
  appium driver run xcuitest open-wda >/dev/null 2>&1 &
  if [ -z "$ADB_BIN" ]; then
    echo "PhoneLab is not installed yet."
    read -k 1 "?Press any key to close..."; exit 0
  fi
  echo ""
  echo "adb is here, so the setup goes on. Until then PhoneLab works with Android only."
fi

cat > config.env <<CFG
NODE_BIN="$NODE_BIN"
APPIUM_JS="$APPIUM_JS"
USER_HOME="$HOME"
PORT=$PORT
CFG

"$NODE_BIN" -e '
const fs=require("fs");
const a=process.argv;
fs.writeFileSync("config.json", JSON.stringify({port:Number(a[1]), nodeBin:a[2], appiumJs:a[3], wdaBundleId:a[4],
  adbBin:a[5]||null, androidHome:a[6]||null, javaHome:a[7]||null}, null, 2));
' "$PORT" "$NODE_BIN" "$APPIUM_JS" "$WDA" "$ADB_BIN" "$ANDROID_HOME_DIR" "$JAVA_HOME_DIR"

# A running PhoneLab has read the old settings and code.
lab_answers() { curl -sf --noproxy '*' -m 2 "http://127.0.0.1:$PORT/api/ping" 2>/dev/null | grep -q '"ok":true'; }
if lab_answers; then
  echo "PhoneLab is running. Closing it, so that it opens with the new settings..."
  curl -sf --noproxy '*' -m 5 -X POST -H "X-Phone-Lab: 1" "http://127.0.0.1:$PORT/api/quit" >/dev/null 2>&1
  for i in $(seq 1 60); do
    lab_answers || break
    sleep 0.25
  done
  lab_answers && echo "PhoneLab did not close. Quit it yourself, then open it again."
fi

chmod +x start-server.sh wda-renew.sh install.command
mkdir -p run logs "$HOME/Applications"

sed -e "s|__LAB_DIR__|$DIR|g" -e "s|__PORT__|$PORT|g" launcher.applescript.template > run/launcher.applescript
rm -rf "$APP"
osacompile -o "$APP" run/launcher.applescript || { echo "Could not build the app."; read -k 1 "?Press any key to close..."; exit 1; }
rm -rf "$OLD_APP"
if iconutil -c icns assets/icon.iconset -o run/applet.icns 2>/dev/null; then
  cp run/applet.icns "$APP/Contents/Resources/applet.icns"
  rm -f "$APP/Contents/Resources/Assets.car"
  /usr/libexec/PlistBuddy -c "Delete :CFBundleIconName" "$APP/Contents/Info.plist" 2>/dev/null
  codesign --force --deep -s - "$APP" 2>/dev/null
  touch "$APP"
  /System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister -f "$APP" 2>/dev/null
  killall Dock 2>/dev/null
fi

echo ""
echo "Done. 'PhoneLab' is in $HOME/Applications."
[[ -d "/Applications/Phone Lab.app" ]] && echo "The old app 'Phone Lab' is still in /Applications: move it to the Trash, and use the new one."
echo "Open it from there (or drag it to the Dock). It opens Chrome."
open -R "$APP"
read -k 1 "?Press any key to close..."
