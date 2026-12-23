// The phone server repeats a text that it refused in its error, and names the keys that it presses.
// Our log files must not keep them.
const { IOS_HEAD } = require('./util');

const QUOTE = String.raw`(?:\\*'|\\+u0027)`; // also as JSON writes it
const CASES = [
  [new RegExp(`Cannot set the element to ${QUOTE}`), new RegExp(`${QUOTE}(?=\\. Did you)`, 'g')],
  [new RegExp(`Cannot convert ${QUOTE}`), new RegExp(`${QUOTE}(?= to float)`, 'g')],
];
// Key codes of the UiAutomator2 server: what it logs when it presses them, and its errors.
const CODES = [
  [/(Pressing keycodes )\[[^\]]*\]?( with modifier \d+)?/g, '$1[…]'],
  [/((?:generate key press|inject long press) event for key code )-?\d+/g, '$1…'],
];
// What the Android tools were asked to type. In their own spelling, so no typed text is found in it.
const COMMAND = /(\bshell '?input'? '?(?:keyboard'? '?)?text'? ).*/;
// The driver and its library on the phone. Lines of every other tag are of the apps, and stay as they are.
const DRIVER = /^[VDIWEF]\/(appium|UiDevice\b|InteractionController\b)/i;
const LOGCAT_HEAD = /^\d\d-\d\d [\d:.]+ ([VDIWEF]\/.*?\(\s*\d+\): )/;
// How a message of the Appium log starts. Exact: a line of the text itself may start with a date.
const APPIUM_HEAD = /^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d:\d{3} - /;
const LINES = 50; // a text with more lines than this is not followed to its end

const lastAt = (close, text, from) => [...text.matchAll(close)].map((m) => m.index).filter((at) => at >= from).pop();

// One per stream: takes lines and gives them back without the quoted text, also over several lines.
// commands: of the Appium server, which writes the commands that it runs.
function createRedactor({ commands = false } = {}) {
  let open = null; // {close, tag, left} while the end of the text is not seen. tag: of logcat, with the pid

  function scan(line, tag) {
    let done = '';
    let rest = line;
    for (;;) {
      // The first of the phrases that is left in the line.
      const [next] = CASES.map(([start, close]) => ({ found: start.exec(rest), close }))
        .filter((c) => c.found).sort((a, b) => a.found.index - b.found.index);
      if (!next) return done + rest;
      const from = next.found.index + next.found[0].length;
      const to = lastAt(next.close, rest, from);
      done += `${rest.slice(0, from)}…`;
      if (to === undefined) {
        open = { close: next.close, tag, left: LINES };
        return done;
      }
      rest = rest.slice(to);
    }
  }

  function line(text) {
    const [head = '', tag = null] = text.match(LOGCAT_HEAD) || [];
    if (tag && !DRIVER.test(tag)) return text;
    // The message with the text ends where another one starts.
    if (open && (open.tag ? tag !== null && tag !== open.tag : APPIUM_HEAD.test(text))) open = null;
    if (!open) return scan(text, tag);
    const body = text.slice(head.length);
    const to = lastAt(open.close, body, 0);
    if (to === undefined) {
      open.left -= 1;
      if (!open.left) open = null;
      return `${head}…`;
    }
    open = null;
    return `${head}…${scan(body.slice(to), tag)}`;
  }

  const codes = (text) => {
    const [, tag] = text.match(LOGCAT_HEAD) || [];
    if (tag && !DRIVER.test(tag)) return text;
    const out = CODES.reduce((all, [code, instead]) => all.replace(code, instead), text);
    return commands ? out.replace(COMMAND, '$1…') : out;
  };

  return (lines) => lines.map((one) => codes(line(one)));
}

// The iPhone log. Of the test service of the phone, which types for us, only: it names each text that it types.
// All after that is cut, up to the next message, as a text may have several lines.
// Some versions of the tool write the name of the phone before the process.
const TEST_SERVICE = /(^| )testmanagerd$/;
const TYPES = /((?:'Type|\bType string|\bTyping|\btype text event for) ')[\s\S]*/i;

function createIphoneRedactor() {
  let ours = false; // the message is of the test service
  let cut = false;
  return (lines) => lines.map((line) => {
    const head = line.match(IOS_HEAD);
    if (head) {
      ours = TEST_SERVICE.test(head[1]);
      cut = false;
    }
    if (!ours) return line;
    if (cut) return '…';
    cut = TYPES.test(line);
    return cut ? line.replace(TYPES, '$1…') : line;
  });
}

module.exports = { createRedactor, createIphoneRedactor };
