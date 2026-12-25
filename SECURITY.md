# Security

PhoneLab runs on your own Mac and drives phones that lie on your desk. It is meant to be reachable from that Mac only.

## Report a problem privately

Please do not open a public issue for a security problem. Use **Report a vulnerability** on the [Security tab](https://github.com/pstt4u/phonelab/security) of this repository: only the maintainer sees it.

Say what you did, what happened, and which version (the commit) you used. A short script or the exact request helps most.

This is a small project with one maintainer. Expect an answer within about a month. Fixes go to `main`; there are no older versions that get patches.

## What counts

- A web page, or another machine on the network, that reaches the page, the API, MCP or Appium of PhoneLab.
- Text that was typed into the phone and shows up in what PhoneLab itself writes down: its action feed, its own log lines, its answers to the AI.
- PhoneLab ending, signing or changing something on the Mac or the phone that is not its own.
- `install.command` or `wda-renew.sh` doing more than they say.

## What is known and meant to be so

These are described in the [README](README.md#safety-and-privacy) and are not treated as vulnerabilities:

- Any program that runs on the same Mac can use the page, MCP and Appium while PhoneLab runs. Press **Turn off** when you are done.
- The AI you connect sees everything on the screen of the phone, and what it reads goes to the provider of that AI.
- The app you test may write what was typed into the log of the phone. PhoneLab keeps those lines as they are.
