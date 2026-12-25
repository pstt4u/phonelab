# Contributing

Bug reports, ideas and pull requests are welcome.

## Report a bug or an idea

[Open an issue](https://github.com/pstt4u/phonelab/issues). For a bug, say:

- the version of macOS, the phone and its iOS or Android;
- what you did, what you expected, what happened;
- what the page showed, word for word.

**Save log** on the page makes a folder with the logs and a screenshot. It helps a lot, but look through it before you attach it: the app you test may have written private things into the log of the phone.

For a security problem see [SECURITY.md](SECURITY.md) instead.

## Before a pull request

For anything larger than a small fix, open an issue first and say what you want to change. It saves you work if the idea does not fit.

What PhoneLab is not going to be, for now: a version for Windows or Linux, a device farm, or a cloud service. It is a local tool for a Mac with one iPhone and one Android phone.

## Work on the code

```bash
git clone https://github.com/pstt4u/phonelab.git
cd phonelab
npm test                          # all tests, a few minutes, no phone needed
node --test test/mcp.test.js      # one file
```

There is nothing to install and nothing to build: plain Node, version 22.21+ or 24.9+, and no npm packages. Please keep it that way.

Where things are is in the [README](README.md#development).

## Rules the code keeps

- **If it cannot be proven, do nothing and say why.** When it is not certain that this is the right field or the right button, PhoneLab does not tap or type; it tells the AI what it found.
- **An answer never claims what is not known.** "The list did not change" is about the list, not about the screen.
- **What was typed is not written down** by PhoneLab: not in its feed, not in its own log lines, and as far as possible not in its answers to the AI. Lines that the tested app writes stay as they are.
- **A fake phone in a test answers like a real one.** Check its answers against a real device, not against a guess, and say in the pull request on which phone and system you checked.
- **PhoneLab ends only what it started.** A helper app, a session or a process of somebody else is left alone.
- Texts on the page and in the help are in English first and Russian second. Both must say the same.

## Pull requests

- One change per pull request, with tests that fail without it.
- `npm test` passes.
- Commit messages in English: one sentence that says what changes for the person who uses PhoneLab.
- No personal data in files: no names, device identifiers, Apple IDs or paths of your home folder.

By sending a pull request you agree that your change is published under the [MIT license](LICENSE).
