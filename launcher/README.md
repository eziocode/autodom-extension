# AutoDOM

Let AI agents drive your Chromium browser (Chrome, Edge, Brave, Arc, Vivaldi, Ulaa) through MCP.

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

1. **Install** with the line above. It needs Node.js 20.19 or newer.
2. **Add the extension.** `autodom setup` opens the `extension` folder and your browser's
   extensions page. Turn on Developer mode, then drag the folder onto the page (or click
   Load unpacked and paste the path it copied for you).
3. **Point your AI tool at AutoDOM.** The MCP server is the command `autodom` with no arguments:

   ```json
   { "mcpServers": { "autodom": { "command": "autodom" } } }
   ```

   On Windows, Node-based clients cannot start npm's `autodom.cmd` shim directly; use
   `{ "command": "cmd", "args": ["/c", "autodom"] }` there.

   For Claude Code: `claude mcp add --scope user autodom -- autodom` (every project; on Windows `-- cmd /c autodom`).

## Where it lives

The first run copies the server and the extension into `~/AutoDOM` (`%USERPROFILE%\AutoDOM` on
Windows) and runs them from there. AutoDOM keeps that folder up to date itself, so new versions
arrive without npm; run `npm update -g @aswincodes/autodom` only when AutoDOM asks you to. Set
`AUTODOM_APP_DIR` to use another folder: give a full path (`~` is not expanded), and set it in
your login environment rather than one shell, because the helper your browser starts does not
see a value set only in a terminal.

`autodom --version` shows the launcher and installed versions; `autodom --help` lists the commands.

Source, documentation and issues: https://github.com/eziocode/autodom-extension
