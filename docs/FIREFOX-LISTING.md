# The add-on's page at Mozilla: texts

For <https://addons.mozilla.org/firefox/addon/autodom/>. The maintainer enters them by hand on the
[developer pages](https://addons.mozilla.org/developers/addon/autodom/edit): nothing here gets to the page by
itself, except that the release workflow sends the release notes along with a version
([RELEASE-SIGNING.md](RELEASE-SIGNING.md#5-the-firefox-add-on)). Keep every sentence true.

The summary, the description and the privacy policy belong to the page. Release notes belong to one version.

The page says so far that the add-on works on Android and handles no data. From 10.0.1 on neither is so: this
version is for Firefox on computers, and it declares its data in its manifest.

## Summary

> Lets your own AI tool work in your Firefox: open pages, click, type, read and take screenshots, through a small
> program on your computer. Needs AutoDOM from npm. With an optional AI chat in the sidebar.

## Description

AutoDOM connects Firefox to the AI tool you already use, such as Claude Code, Codex, Cursor, VS Code or a JetBrains
IDE. Your tool can then open pages, click, type, fill in forms, read a page, take screenshots and look at a page's
console and network traffic.

**You need a second part.** The add-on alone does nothing with your AI tool. It talks to the AutoDOM server on your
computer, which you install with Node.js:

`npm install -g @aswincodes/autodom`

`autodom setup --browser firefox`

Setup prints the next steps. Start Firefox once before it.

**What you get**

- Agents work in tabs of their own and leave your tabs alone, unless you let them take one.
- Approvals: in the sidebar you can have AutoDOM ask before it changes something on a site, and set rules per site.
- A chat in the sidebar, with an AI provider or a local AI program that you set up. It is optional.
- Workflows that you record once and run again.

**What you should know**

- Firefox 153 or newer, on a computer. Not for Android. Tested on macOS; Windows and Linux are not tested yet.
- A few things that Chromium browsers allow are not possible in Firefox. The tool then says so.
- An AI tool can make mistakes, and a web page can try to mislead it. Use approvals on sites that matter to you.
- AutoDOM works in private windows only if you allow it there.
- Nothing is sent to the authors of AutoDOM. What your AI tool reads goes to that tool and its provider. See the
  privacy policy.

AutoDOM is open source (MIT): https://github.com/eziocode/autodom-extension

## Release notes 10.0.1

This version replaces 2.1.0 and is a new start for AutoDOM in Firefox.

- **You need the new AutoDOM server.** Version 2.1.0 does not work with it, and this version does not work with a
  server older than 10.0.1. Run `npm install -g @aswincodes/autodom`, then `autodom setup --browser firefox`.
- **Firefox asks you to accept new permissions.** Until you do, it keeps 2.1.0. New are: messages with the AutoDOM
  program on your computer, notifications, downloads, and seeing and changing requests of pages. The privacy policy
  and the source explain each.
- **It now declares the data it handles:** website content, website activity, browsing activity and authentication
  information (cookies). It goes to your own AI tool, never to the authors.
- **Your settings stay.** The key of an AI provider has to be entered again: it is kept in memory only.
- It needs Firefox 153 or newer, on a computer. On Android 2.1.0 stays the last version.
- New: tabs of their own for each conversation, approvals in the sidebar, private windows if you allow them,
  dialogs, network tools, recordings and workflows.
- The sidebar opens with Alt+Shift+K. Ctrl+Shift+K belongs to Firefox.

## Privacy policy

**In short:** AutoDOM has no servers and no accounts, and its authors receive nothing. What the add-on reads goes to
the AutoDOM server on your own computer and from there to the AI tool you connected, or to the AI provider you set
up in the chat. What those do with it is in their own policies.

**What the add-on handles**

- *Website content:* text, structure and pictures of the pages that your AI tool or the chat works on, files you
  let it upload, and if asked for, console messages, network traffic and recordings of a tab.
- *Website activity:* clicks, typing and requests in those tabs.
- *Browsing activity:* address and title of your open tabs, when your AI tool lists them, and the addresses it works on.
- *Authentication information:* cookies, when a tool asks for them, and in recordings of network traffic. The values
  of cookies are shown to the tool only after you approve it.

**Where it goes**

- *To the AutoDOM server on your computer,* over a connection that does not leave it (127.0.0.1). Both sides first
  prove that they belong to you.
- *To the AI tool you connected.* It usually sends what it reads to its own AI provider.
- *To the AI provider you set up in the chat,* if you use the chat: your question, the conversation, and what the
  chat reads of the page. Your key goes to that provider only, in some cases by way of the AutoDOM server on your
  computer.
- *To the websites you visit,* as with any use of a browser.
- To nobody else. There are no statistics, no advertising and no error reports. Firefox itself gets updates of the
  add-on from Mozilla. The AutoDOM server asks GitHub for a new version of itself when you or your settings tell it
  to update, and `autodom setup` asks Mozilla which version is on this page.

**What is stored, and where**

- *In the add-on's storage in Firefox:* your settings, approval rules, saved workflows with the text they type,
  schedules, the history of runs, and for running sessions the site of their tabs. Chats are kept there only if you turn
  that on. The key of an AI provider is kept in memory and is gone when Firefox closes.
- *On your computer, in the folder `.autodom` of your home folder:* a log of the calls (time, tool, site, decision;
  kept 90 days), a log of failed calls, the newest 50 scripts that an agent ran, notes about sites, and files you
  save. Typed text, form values and cookie values are taken out of the logs; a script is kept as it was written.
- *In your computer's temporary folder:* small pictures of what each action did, so that the AI tool can look at
  them. They are deleted when its session ends, or after 15 minutes without a new one.
- Removing the add-on removes its storage. The folder stays until you delete it.

**Private windows.** AutoDOM works there only if you allow it in Firefox. Then your AI tool can see address and title
of private tabs when it lists tabs. AutoDOM does not store what happens there, except for files that you or the
tool name; the exact limits are in the security notes.

**Your choices.** You can take away the access to websites at any time in `about:addons`, have AutoDOM ask before
changes, and remove it.

Details: https://github.com/eziocode/autodom-extension/blob/main/SECURITY.md. Questions:
https://github.com/eziocode/autodom-extension/issues
