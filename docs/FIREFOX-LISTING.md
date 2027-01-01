# The add-on's page at Mozilla: texts

> **Not used at the moment.** AutoDOM is to be distributed by ourselves, with Mozilla's signature
> ([RELEASE-SIGNING.md](RELEASE-SIGNING.md#5-the-firefox-add-on)). These texts are for the page, if it comes back.
> An add-on for the page must not have `update_url` in its manifest, which the one that we build now has:
> [what is needed](RELEASE-SIGNING.md#if-the-page-at-mozilla-comes-back).

For <https://addons.mozilla.org/firefox/addon/autodom/>. The maintainer enters them by hand on the
[developer pages](https://addons.mozilla.org/developers/addon/autodom/edit): nothing here gets to the page by
itself. Keep every sentence true, and the privacy policy
complete when the code stores or sends something new.

The summary, the description and the privacy policy belong to the page. Release notes belong to one version.
Release notes and privacy policy are plain text and shown as they are: no Markdown, and each paragraph is one line.

The page was made for 2.1.0. It said that the add-on works on Android and handles no data. From 10.0.1 on neither is so:
this version is for Firefox on computers, and it declares its data in its manifest. Enter these texts **before** you
submit a version, so that a reviewer never finds texts that do not fit it.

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

`autodom setup --browsers firefox`

Setup prints the next steps. Firefox need not have been started before.

**What you get**

- Agents work in tabs of their own and leave your tabs alone, unless you let them take one.
- Approvals in the sidebar. A connected AI tool works without asking until you set a rule, for one site or for all;
  only uploads, the values of your cookies and a few similar calls ask even without one. A chat that uses an AI
  provider directly asks before it changes something, unless you turn that off.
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

- You need the new AutoDOM server. Version 2.1.0 does not work with it, and this version does not work with a server older than 10.0.1. Run: npm install -g @aswincodes/autodom and then: autodom setup --browser firefox
- It links by itself. Version 2.1.0 had a switch for that, which was off at first; this version always links to your own AutoDOM server when it runs, and can start it.
- Firefox asks you to accept new permissions. Until you do, it keeps 2.1.0. New are, among others: messages with the AutoDOM program on your computer, notifications, downloads, and seeing and changing requests of pages. SECURITY.md in the source explains each.
- It now declares the data it handles: website content, website activity, browsing activity and authentication information (cookies). It goes to your own AI tool and to the AI provider you set up, never to the authors. See the privacy policy.
- Your settings stay. The key of an AI provider has to be entered again: it is kept in memory only.
- It needs Firefox 153 or newer, on a computer. On Android, 2.1.0 stays the last version.
- New: tabs of their own for each conversation, approvals in the sidebar, private windows if you allow them, dialogs, network tools, recordings and workflows.
- The sidebar opens with Alt+Shift+K. Ctrl+Shift+K belongs to Firefox.

## Privacy policy

AutoDOM has no servers of its own and no accounts, and its authors receive nothing. What the add-on reads goes to the AutoDOM server on your own computer and from there to the AI tool you connected, or to the AI provider you set up in the chat. What those do with it is in their own policies.

WHAT THE ADD-ON HANDLES

- Website content: text, structure and pictures of the pages that your AI tool or the chat works on, files you let it upload, and if asked for, console messages, network traffic and recordings of a tab.
- Website activity: clicks, typing and requests in those tabs.
- Browsing activity: address and title of your open tabs, when your AI tool lists them, and the addresses it works on.
- Authentication information: cookies and logins, within the limits below.

COOKIES AND LOGINS

- The cookie tool lists names and properties. It shows values only after you said yes, once for a site and a session, with two exceptions: you made a rule that allows this tool, or you turned off asking for the chat (see below).
- Recordings of network traffic replace what AutoDOM recognises as cookies, tokens and passwords. A recording with nothing replaced needs your yes in the same way, with the same exceptions.
- An AI tool can also run scripts in a page. Such a script can read everything that the page itself can read, including its storage and those cookies that the website does not close to scripts (HttpOnly). The limits above do not stop that.

WHEN AUTODOM ASKS YOU

- A connected AI tool: without a rule of yours its actions run without asking, scripts included. The exceptions are uploads, values of cookies, recordings with nothing replaced, and cookies or requests with your login on another site than the one it works on. With a rule you can have AutoDOM ask, or refuse, for one site or for all.
- The chat in the sidebar, when it uses an AI provider directly: it asks before it changes something, and for cookie values, uploads and the like each time. If you turn off "Prompt before mutating actions" in the settings, it asks for none of these.
- The chat in the sidebar, when an AI program on your computer answers (such as Claude or Copilot): what is said above of a connected AI tool holds.

WHERE THE DATA GOES

- To the AutoDOM server on your computer, over a connection that does not leave it (127.0.0.1). Both sides first prove that they belong to you.
- To the AI tool you connected. It usually sends what it reads to its own AI provider, and keeps its own history.
- To the AI provider or the AI program you set up in the chat, if you use the chat: your question, the conversation, and what the chat reads of the page. Your key goes to that provider only, in some cases by way of the AutoDOM server on your computer.
- To the websites you visit, as with any use of a browser.
- To nobody else. There are no statistics, no advertising and no error reports.

UPDATES

- Firefox gets new versions of the add-on from Mozilla.
- When the add-on is newer than the AutoDOM server, or when you press Update or Fix, the server gets its new version from GitHub and installs it, with parts from npm if they have changed. In the first case it does not ask you. GitHub and npm see your network address then. To turn both off, set AUTODOM_SERVER_SELF_UPDATE=0 in the environment of your whole user account, since Firefox can start the server too.
- If you ask for it in the settings, AutoDOM installs an AI program for the chat from npm.
- autodom setup asks Mozilla which version is on this page.

WHAT FIREFOX STORES FOR THE ADD-ON

- Your settings, among them the AI provider and its address, and technical data: a random number for this install, ports, the folder of the server, and the state of updates.
- Approval rules, and what you allowed or refused the chat for good on a site.
- A log of the last 500 actions of chats that use an AI provider directly: time, site, tool and decision. What an AI program does for the chat is in the server's logs, as for a connected AI tool.
- Saved workflows with the text they type, shortcuts, and schedules with their prompts and last result.
- The history of workflow runs, 50 unless you change it: steps, errors and what changed on the page.
- Sessions of AI tools: a number, the name of the task, its tabs and the site of each. Of the last 200 that have ended, only when and why.
- Chats, only if you turn on that they are kept: the current one and up to 20 earlier ones.
- In memory only, gone when Firefox closes: the key of an AI provider, a log of messages, calls that wait for your approval, and what is needed to undo a run.
- Removing the add-on removes all of this.

WHAT THE SERVER STORES ON YOUR COMPUTER

In the folder .autodom of your home folder. It stays until you delete it.

- audit: a log of the calls that change something: time, tool, site, decision, error, and the details of the call. An address in it can hold words that were searched for. Kept 90 days.
- logs: calls that failed, 2 MB at most. With AUTODOM_WIRE_LOG=1, which is off unless you set it, or if the entry of your AI tool starts server/wrapper.js, also every message as it is, typed text included.
- runs: the newest 50 scripts that an AI tool ran: the script, its calls, what it printed, and the beginning of its result, which can be text of a page.
- runs, paused scripts: while a script waits for your approval, a second file holds the script, what it was given and the full results of its calls, with nothing removed: that can be text of pages and passwords. It is deleted when the script goes on or ends. If you do not answer and the script is not taken up again, it stays until 50 newer runs have pushed it out or you delete it.
- scripts and workflows: what you or your AI tool saved, with the text that workflows type.
- exports: workflows that were exported.
- sites: notes about a site, such as which button worked. No text of pages and nothing typed.
- run, waiting-sessions and active-browser: the secret with which the parts of AutoDOM recognise each other, numbers of sessions, and which browser was used last.

In the other logs, text typed by tools, form values and values of cookies are replaced. A script is kept as it was written, with any password in it.

In the temporary folder of your computer:

- Small pictures of what each action of an AI tool did, with the address and title of the page. They are deleted when its session ends, or after 15 minutes without a new one.
- Technical logs of the server and the helper, which hold the length of a chat question and answer but not their text, a file with the secret above, and for a moment files for an update or for a chat with an AI program.

Elsewhere:

- Recordings, network recordings, traces and PDFs: where the call says, otherwise in your Downloads folder.
- The program itself in the folder AutoDOM of your home folder, and the entry by which Firefox finds the helper.
- If you let autodom setup change the settings of an AI tool, a copy of the old settings file beside it.

PRIVATE WINDOWS

AutoDOM works there only if you allow it in Firefox. Then your AI tool can see address and title of your private tabs when it lists tabs. AutoDOM is built not to keep what happens there, with these exceptions: files that a call names; the number of the session with the word incognito, and in the logs the time and the tool; a saved script or prompt that names a page; and cases it cannot recognise, such as a part of an address used in a later call, or a script that hides that it opens a private window. SECURITY.md has the exact limits.

YOUR CHOICES

You can take away the access to websites at any time in about:addons, set approval rules, delete the folder .autodom, and remove the add-on.

The settings have buttons that clear: the history of workflow runs, the log of the chat's actions, the message log and the log of failed calls, unsaved recordings and undo data, the small pictures, and on the server exported workflows and audit files older than 7 days. Another one clears what you allowed the chat on sites. Saved chats are cleared in the chat. The records of scripts, saved scripts, notes about sites and the newer audit files have no button: delete their files.

Details: https://github.com/eziocode/autodom-extension/blob/main/SECURITY.md
Questions: https://github.com/eziocode/autodom-extension/issues
