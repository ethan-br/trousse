# Trousse

Trousse lets you manage your skills and MCP servers in one place and sync them across Claude Code, Codex, Cursor, Grok Build, OpenCode, and Antigravity.

## Install

Run the command for your computer. It automatically downloads the right file from [GitHub Releases](https://github.com/ethan-br/trousse/releases) and installs Trousse for you — you don't need to download anything from Releases separately.

**Windows** — open **PowerShell** from the Start menu, paste this, and press Enter:

```powershell
irm https://raw.githubusercontent.com/ethan-br/trousse/main/scripts/install.ps1 | iex
```

**macOS & Linux** — open **Terminal**, paste this, and press Enter:

```sh
curl -fsSL https://raw.githubusercontent.com/ethan-br/trousse/main/scripts/install.sh | sh
```

*(On macOS/Linux, if the installer prints an `export PATH=...` line at the end, run that line too so your terminal can find `trousse`.)*

> **What are the `.zip` and `.tar.gz` files on GitHub Releases?**
> They contain the exact same `trousse` program for manual download. Trousse is a terminal app, so **double-clicking `trousse.exe` just flashes a window and closes.** If you downloaded it manually, unzip it, open PowerShell or Terminal in that folder, and run `.\trousse.exe ui --open` (Windows) or `./trousse ui --open` (macOS/Linux).

## Quickstart

1. **Open Trousse** — in PowerShell or Terminal, run:

   ```sh
   trousse ui --open
   ```

   This opens Trousse in your browser. You can also open the address printed in your terminal. Keep the terminal window open while you use it (press `Ctrl+C` when you're done).

2. **Choose what to adopt.** In a new workspace, **Discover & adopt** opens automatically. Select the skills and MCP servers you want Trousse to manage. Items already managed by Trousse are shown for reference.

   Choose **This machine** to keep the settings local, or **Shared** to let the workspace’s machines inherit them. Hub workspaces save discovered items to **Shared**. Click **Adopt** to save your selection in Trousse. Your existing Trousse settings stay in place.

   Choose **Skip for now** to go straight to the workspace. Your browser remembers that choice for this workspace. Workspaces that already have saved skills or MCP servers open directly. To check for new items, open **Discover & adopt** from the toolbar.

3. **Sync your tools** — add, edit, or toggle anything you want, then click **Review & apply** in the top-right to update your tools.

## More docs

See [docs/reference.md](docs/reference.md) for:

- [CLI workflow](docs/reference.md#cli-workflow) and [CLI reference](docs/reference.md#cli-reference)
- [Folder store and Git backup](docs/reference.md#folder-store-and-git-backup)
- [Secrets, vault, and MCP proxy](docs/reference.md#secrets-vault-and-mcp-proxy)
- [Multi-machine Hub sync](docs/reference.md#multi-machine-hub-sync)
- [Manual install and installer options](docs/reference.md#manual-install-and-installer-options)
- [Build from source](docs/reference.md#build-from-source) and [Development](docs/reference.md#development)

## License

MIT. See [LICENSE](LICENSE).
