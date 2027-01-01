# AutoDOM

Lets AI agents use your browser through MCP: Chrome, Edge, Brave, Arc, Vivaldi, Ulaa and other Chromium
browsers. Firefox 153 and newer works too, but at the moment there is no add-on signed by Mozilla, which a normal
Firefox needs: `autodom setup --browsers firefox` tells you whether it is there, and what else works. Installing a signed
add-on has not been tested yet, because there is none.

```sh
npm install -g @aswincodes/autodom && autodom setup
```

Windows PowerShell 5.1 does not accept `&&`; run the two commands on separate lines:

```powershell
npm install -g @aswincodes/autodom
autodom setup
```

Supported installs are `npm install -g @aswincodes/autodom` and `npx -y @aswincodes/autodom`; pnpm global installs are not supported yet. npm 11 may warn that it
skipped the package's install scripts; that is harmless, because `autodom setup` does the same work.

## Three steps

1. **Install** with the line above. It needs Node.js 20.19+, 22.12+ or 23+.
2. **Tick what you want** in `autodom setup`: browsers, AI tools, and places for the skill file that teaches an agent
   how to use AutoDOM. It shows every file it will change, asks, and keeps backups.
3. **Add the extension.** Setup opens the `extension` folder and your browser's extensions page. Turn on Developer
   mode, then drag the folder onto the page (or click Load unpacked and paste the path it copied for you). Setup waits
   for the link and checks everything at the end.

Later: `autodom setup` again for another browser or tool, `autodom status` to see what is set up and what is broken,
`autodom uninstall` to take out what setup added. For scripts:

```sh
autodom setup --browsers chrome,firefox --clients claude-code,cursor --yes
```

Setup was tested on macOS with Chrome and Firefox, not yet on Windows, on Linux and with other browsers.

For an AI tool that setup does not know, the MCP server is the command `autodom` with no arguments:

```json
{ "mcpServers": { "autodom": { "command": "autodom" } } }
```

On Windows, Node-based clients cannot start npm's `autodom.cmd` shim directly; use
`{ "command": "cmd", "args": ["/c", "autodom"] }` there.

## Where it lives

The first run copies the server and the extension into `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on
Windows) and runs them from there. AutoDOM keeps that folder up to date itself, so new versions
arrive without npm; run `npm update -g @aswincodes/autodom` only when AutoDOM asks you to. Set
`AUTODOM_APP_DIR` to use another folder: give a full path (`~` is not expanded), and set it in
your login environment rather than one shell, because the helper your browser starts does not
see a value set only in a terminal.

`autodom --version` shows the launcher and installed versions; `autodom --help` lists the commands;
`autodom --stop` stops the server.

Updating to 10.0.0? Agents now have to pass a session id:
https://github.com/eziocode/autodom-extension/blob/main/CHANGELOG.md#1000

Source, documentation and issues: https://github.com/eziocode/autodom-extension
