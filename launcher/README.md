# AutoDOM

Lets AI agents use your browser through MCP: Chrome, Edge, Brave, Arc, Vivaldi, Ulaa and other Chromium
browsers, and Firefox 153 and newer with the add-on from [its page at Mozilla](https://addons.mozilla.org/firefox/addon/autodom/).
It has to be version 10.0.1 or newer; `autodom setup --browser firefox` tells you whether it is there.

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
2. **Add the extension.** `autodom setup` opens the `extension` folder and your browser's
   extensions page. Turn on Developer mode, then drag the folder onto the page (or click
   Load unpacked and paste the path it copied for you).
3. **Point your AI tool at AutoDOM.** The MCP server is the command `autodom` with no arguments:

   ```json
   { "mcpServers": { "autodom": { "command": "autodom" } } }
   ```

   On Windows, Node-based clients cannot start npm's `autodom.cmd` shim directly; use
   `{ "command": "cmd", "args": ["/c", "autodom"] }` there.

   VS Code wants the key `servers` instead of `mcpServers`.

   For Claude Code: `claude mcp add --scope user autodom -- autodom` (every project; on Windows `-- cmd /c autodom`).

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
