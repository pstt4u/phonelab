<div align="center">

<img src="public/icon.png" width="96" alt="">

# PhoneLab

### Your AI tests the app on a real phone. You watch it live, and take over any time.

An MCP server and a live control room for real iPhone and Android phones.<br>
Connects to Claude Code, Claude Desktop, Codex, Cursor and VS Code with one button, and to any other MCP client.

![macOS](https://img.shields.io/badge/macOS-only-1d1d1f)
![iPhone and Android](https://img.shields.io/badge/real-iPhone%20%2B%20Android-ff9a27)
![MCP](https://img.shields.io/badge/MCP-11%20tools-ff9a27)
![No npm dependencies](https://img.shields.io/badge/npm%20dependencies-0-2ea44f)
[![MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)

[Quick start](#quick-start) · [Connect your AI](#connect-your-ai) · [What the AI can do](#what-the-ai-can-do) · [How it works](#how-it-works) · [Safety](#safety-and-privacy) · [FAQ](#faq)

<img src="assets/demo.gif" width="900" alt="Demo: you ask the AI to order a coffee with a promo code. On the PhoneLab page the phone goes through the order step by step, the list on the right shows each step, then an error of the app and a note: the promo code is applied, but the total stays the same">

<sub>The page of PhoneLab. The coffee app and the steps are made up for this demo, and the waiting is cut out.</sub>

</div>

## Say it, and watch it happen

> Open my app, order a coffee with the promo code BEAN10 and check the total. If something is wrong, save the logs.

The AI opens the app on your phone, taps, types, scrolls, and notices that the discount never reached the total. You see every step as it happens, with the app's own error right beside it. The logs around that error and a screenshot are already in a folder, ready for the bug report.

No test scripts, no selectors. Just say what to check.

## Why PhoneLab

An MCP server gives an AI hands. PhoneLab also gives **you** eyes and a brake.

| | |
|---|---|
| 👀 **You see everything** | The live screen of the phone, each step of the AI, and errors of the app the moment they happen |
| ✋ **You can step in** | Press **Take control**, enter the password or fix the state yourself, then give the phone back. The AI waits |
| 📱 **Real phones** | Your build on your own device, on a cable. No simulator, no cloud, no jailbreak |
| 🎯 **No guessing** | If it is not sure which button is meant, PhoneLab taps nothing and tells the AI why |
| ⚡ **Easy on tokens** | The screen is a short text list, not a picture, and after each action the AI gets only what has changed |
| 🐞 **Ready bug reports** | The logs around the error, a screenshot and the list of steps, saved in one click or by the AI itself |

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="assets/screenshot-dark.png">
  <img src="assets/screenshot-light.png" alt="The PhoneLab page: the phones on the left, the live screen of an iPhone in the middle, and on the right the list of what the AI did, with an error of the app and a note about a bug">
</picture>

## Quick start

You need:

- a Mac with [Node.js](https://nodejs.org) 22.21+ (version 22) or 24.9+, and Google Chrome;
- for an iPhone: [Xcode](https://apps.apple.com/app/xcode/id497799835), [Homebrew](https://brew.sh) and an Apple ID, a free one is enough;
- a phone and a USB cable that carries data.

For an iPhone start the download of Xcode first: it takes the longest, and PhoneLab can be installed meanwhile.

**1. Get it and run the installer**

```bash
git clone https://github.com/pstt4u/phonelab.git
cd phonelab
./install.command
```

It installs what is missing: [Appium](https://appium.io), its iPhone and Android drivers, Appium Inspector and the iPhone tools. For Android it offers to install `adb`. Then it builds **PhoneLab.app** in the Applications folder of your home folder. Open it: the page comes up in Chrome.

**2. Connect your phone**

**Android**, a few minutes:

1. Tap **Build number** in Settings → About phone 7 times, then turn on **USB debugging** in Developer options.
2. Plug in the cable and tap **Allow**.
3. Pick the phone on the left of the page.

**iPhone**, once, and most of the time goes into the download of Xcode:

1. Open Xcode once. When it offers components, choose **iOS** (several GB); the other platforms are not needed.
2. Add your Apple ID in Xcode → Settings → Apple Accounts.
3. In PhoneLab pick the iPhone on the left. From here on the page shows each step and goes on by itself.
4. Plug in the cable, unlock the iPhone and tap **Trust**.
5. Turn on **Developer Mode**: Settings → Privacy & Security on the iPhone. It restarts.
6. If the page asks for it, press **Open the project in Xcode** and wait until the page goes on. Then Xcode may be closed.
7. Press **Sign and install**. PhoneLab signs its small helper app (WebDriverAgent) with your Apple ID and puts it on the iPhone, in 1–3 minutes.
8. Allow the app on the iPhone: Settings → General → VPN & Device Management → your Apple ID → **Trust**. Then press **Check again** on the page.

More about each step, and what to do when one fails, is under **Help** on the page (`public/guide.html`), in English and Russian.

> [!NOTE]
> With a free Apple ID the helper app on the iPhone works for 7 days. PhoneLab shows how many are left, and **Renew** signs it again.

## Connect your AI

On the PhoneLab page press **Set up** beside **AI**, then **Connect** beside your app: Claude Code, Claude Desktop, Codex, Cursor or VS Code. PhoneLab adds itself to the settings of the app, leaves your other servers alone and keeps a copy of the settings.

PhoneLab must be running while the AI works with a phone. Start it before the AI app: if the AI does not see the tools, quit the app and open it again.

<details>
<summary>By hand, or another app</summary>

**Claude Code**

```bash
claude mcp add --transport http --scope user phonelab http://localhost:4800/mcp
```

**Codex**, in `~/.codex/config.toml`:

```toml
[mcp_servers.phonelab]
url = "http://localhost:4800/mcp"
```

**Apps that take the address of a server**, such as Cursor:

```json
{
  "mcpServers": {
    "phonelab": { "url": "http://localhost:4800/mcp" }
  }
}
```

**VS Code**, in its `mcp.json` (command "MCP: Open User Configuration"):

```json
{
  "servers": {
    "phonelab": { "type": "http", "url": "http://localhost:4800/mcp" }
  }
}
```

**Apps that only start a program**, such as Claude Desktop. Use full paths, `which node` shows the first one:

```json
{
  "mcpServers": {
    "phonelab": {
      "command": "/path/to/node",
      "args": ["/path/to/phonelab/lib/stdio-bridge.mjs", "http://localhost:4800/mcp"]
    }
  }
}
```

</details>

**Your own Appium tests** can use PhoneLab as a normal Appium server at `http://127.0.0.1:4723`. The capabilities are in the help.

## What the AI can do

| Tool | What it does |
|---|---|
| `phones` | Which phones are connected and ready |
| `screen` | The screen as a text list, with a picture if asked |
| `tap` | A tap, long press or double tap, by text, id or point; can wait for the element first |
| `type` | Types into a field, can empty it first and press Enter after |
| `swipe` | Scrolls a list, once or until a text is on the screen |
| `drag` | Moves something from one point to another |
| `wait_for` | Waits until something appears or goes away |
| `press` | Home, Back, Enter, hide the keyboard |
| `app` | Opens, closes or restarts an app |
| `logs` | Reads the log of the phone: errors, or lines with a text |
| `save` | Keeps a screenshot, the logs and a note for you |

This is what the AI gets instead of a picture:

```text
app in front: Bean Street (com.example.beans)
screen 390x844
Text "Your order" @91,85
Button "Flat white, Oat milk, large, $4.80" @195,188
Field "Promo code" id=promoInput @150,527 = "BEAN10"
Button "Pay $12.30" id=payButton @195,769
```

After an action it gets only what is new, changed or gone. That is less to read, and it is easier to notice that nothing happened.

## How it works

```mermaid
flowchart LR
  AI["AI<br/>Claude Code, Cursor…"] -- MCP --> S
  You["You<br/>in the browser"] <-- "live screen, actions, control" --> S
  T["Your Appium tests"] --> S
  subgraph Mac["Your Mac"]
    S["PhoneLab"] --> A["Appium"]
  end
  A -- WebDriverAgent --> I["iPhone"]
  A -- UiAutomator2 --> D["Android"]
```

- **PhoneLab** is one Node.js server: the page, the MCP server and a proxy in front of Appium. It has no npm dependencies and no build step.
- **Control** belongs to one side at a time. All commands pass through PhoneLab, so while you have the phone, the AI can look but not touch.
- **Names must match in full.** With a part of a name nothing is tapped: the AI gets the list of candidates. What is covered by something else is not tapped by name either.
- **Before it answers**, PhoneLab waits until the screen has come to rest, and only then tells what is on it.
- **If the phone did not answer** an action, the AI is told that it may have been done, so that it looks before it repeats it.

## Safety and privacy

- The page, MCP and Appium are open only on this Mac, not on your network. But **any program on the Mac can use them** while PhoneLab runs. Press **Turn off** when you are done.
- PhoneLab itself sends nothing to the internet. Only the renewal of the iPhone signature goes to Apple, through Xcode. **What your AI reads from the screen and the logs goes to the provider of that AI.**
- The AI sees everything on the screen of the phone. Use a test account and a test build where you can.
- PhoneLab does not write down what was typed, only how long it was. The app you test may still write it into the log of the phone. Look through saved logs before you share them.

## Good to know

- It works on macOS only.
- It is made for one iPhone and one Android phone at a time.
- An iPhone is slower than Android: an action takes about 2 to 9 seconds, depending on how much is on the screen.
- Apps that forbid screen capture, like many banking apps, show a black picture.

## FAQ

**Can Claude Code control a real iPhone?**<br>
Yes. With PhoneLab it can tap, type, scroll and read the screen and the logs of an iPhone on a cable. There is no jailbreak: it uses WebDriverAgent, the same helper app that Appium uses.

**Do I need a paid Apple developer account?**<br>
No, a free Apple ID is enough. Then the helper app has to be renewed every 7 days, with one button.

**Do I need to change my app?**<br>
No. Names and ids for accessibility help the AI to find things, but it can also tap by a point on the screen.

**Does it work with React Native, Flutter, SwiftUI or Kotlin apps?**<br>
PhoneLab reads the accessibility tree that the phone gives, whatever the app is made with. It has been used with a React Native app on both phones. The better the accessibility of an app, the more the AI sees.

**Is it for simulators too?**<br>
No, it is made for real phones.

**How is it different from Appium?**<br>
Appium is the engine inside. PhoneLab adds the MCP tools, the live page, the hand-over between you and the AI, and the saved evidence. Your own Appium tests can run through it as well.

## Development

```bash
npm test                          # all tests, a few minutes, no phone needed
node --test test/mcp.test.js      # one file
```

| Where | What |
|---|---|
| `server.js` | The server: page, API, MCP, proxy |
| `lib/` | Phones, sessions, control, logs; the MCP tools are in `mcp-tools.js`, reading of the screen in `ui-tree.js` |
| `public/` | The page and the help |
| `test/` | Tests with fake phones |

Found a bug or have an idea? [Open an issue](https://github.com/pstt4u/phonelab/issues). Want to change the code? See [CONTRIBUTING.md](CONTRIBUTING.md). For a security problem see [SECURITY.md](SECURITY.md).

If PhoneLab saved you some manual testing, a ⭐ helps others find it.

## License

[MIT](LICENSE). The font [Onest](https://github.com/googlefonts/onest) is under the [SIL Open Font License](public/fonts/OFL.txt).

PhoneLab is an independent project. It is not affiliated with or endorsed by Apple, Google, Anthropic, OpenAI, Microsoft or any other company named here. iPhone, iOS, Xcode, Android and all other product names belong to their owners.
