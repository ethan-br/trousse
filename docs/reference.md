# Trousse Reference

Looking to get started quickly? See the [README](../README.md).

## Upgrading from a version that managed MCP servers

Trousse now manages and syncs skills only, and it does not read MCP data written by older versions. A store or state directory that still contains MCP data must be cleaned before it loads: remove `mcps` from `shared/config.json` and `machines/*/config.json`, remove `proxyPort` from `machine.json`, and remove MCP entries from `ownership.json`. MCP server entries that an earlier version wrote into harness configs (pointing at the removed local proxy or the removed `trousse exec` command) will no longer work either; remove them with each harness's own MCP settings. The old `vault/` directory and `proxy.json` can be deleted.

In a Hub workspace, upgrade the Hub and every joined machine together.

## Manual install and installer options

The one-line installers in the [README](../README.md#install) download the matching release archive and verify it against `SHA256SUMS.txt`.

### Installer environment variables

- `TROUSSE_VERSION`: Release tag to install (`latest` by default).
- `TROUSSE_INSTALL_DIR`: Custom install directory.
- `TROUSSE_REPO`: GitHub repository as `owner/name` (default `ethan-br/trousse`).
- `GITHUB_TOKEN` or `GH_TOKEN`: Used when installing from a private repository or to avoid GitHub API rate limits (for a private repository, fetch the installer with that token or run `scripts/install.sh` / `scripts/install.ps1` from a local clone).

Default install locations:

- **macOS and Linux**: `~/.local/bin` (the installer does not edit your shell profile; if the install directory is not on `PATH`, it prints the `export PATH=...` command, e.g. `export PATH="$HOME/.local/bin:$PATH"`).
- **Windows**: `%LOCALAPPDATA%\Trousse\bin` (added to your user `Path` and the current PowerShell session's `$env:Path`; open a new terminal in any other window that was already running).

### Manual download from GitHub Releases

Release assets on [GitHub Releases](https://github.com/ethan-br/trousse/releases):

- `trousse-darwin-arm64.tar.gz`
- `trousse-darwin-x64.tar.gz`
- `trousse-linux-x64.tar.gz`
- `trousse-linux-arm64.tar.gz`
- `trousse-windows-x64.zip`
- `SHA256SUMS.txt`

Extract the binary, put it on your `PATH` (or run it directly from the extracted folder in a terminal), and confirm it works:

```sh
trousse --version
```

`trousse -v` and `trousse -V` print the same version.

### Web UI options

`trousse ui --open` initializes the local workspace if needed, prints its URL, and opens that URL in your browser. The default URL is `http://127.0.0.1:3141`.

The UI listens on `127.0.0.1` only. Use `--port 0` to let the operating system select a free port, or `--port PORT` to select one yourself. You can omit `--open` and open the printed URL yourself. `--host` accepts only `127.0.0.1`.

## CLI workflow

Paths below use `~`. On Windows that is `%USERPROFILE%`. The default store is `~/.trousse/store`. Machine state lives in `~/.trousse/state`.

```sh
trousse init
trousse discover
trousse adopt example-skill
```

`init` creates the store and records discovered harnesses in `machine.json`. Running it again is safe: the existing store stays, and harnesses that were not recorded yet are merged in. `discover` scans this machine's config and skills paths and the supported native CLIs on `PATH`. An installed CLI is listed even when it has no user config yet, using its default config and skills paths. It does not print skill ids. Skill ids are the directory names under each printed skills path (or pick items with **Discover & adopt** in the Web UI).

Grok Build reads `config.toml` and `skills/` from `$GROK_HOME`, which defaults to `~/.grok`. Trousse also checks T3 Code's `~/.t3/userdata/settings.json` (or `$T3CODE_HOME/userdata/settings.json`) for Grok provider instances. This includes legacy Cursor-driver instances labeled “Grok Build.” Trousse uses a configured non-secret `GROK_HOME` for discovery. Standalone Cursor retains its own target at `~/.cursor/skills`. Use **Refresh detected targets** in the local UI or run `trousse init` to add a discovered Grok profile to an existing machine configuration.

`adopt` copies the ids you name into the store. `trousse adopt` with no ids adopts nothing. Pass every id you want, for example `trousse adopt example-skill other-skill`. `--shared` writes the shared layer instead of this machine only.

Review the plan before changing harness files:

```sh
trousse plan
```

`plan` prints the pending changes and leaves harness files untouched. When that plan is the one you want, write it:

```sh
trousse apply
```

With no conflicts, `apply` does not need `--digest`.

Check the result:

```sh
trousse doctor
```

`doctor` reports store problems and checks installed harness paths and configuration, including custom paths saved in `machine.json`.

Scripts that must apply one exact plan can read `planDigest` from `trousse plan --json` and run `trousse apply --digest PLAN_DIGEST`. That apply refuses if the plan changed. `--force` applies when the plan lists conflicts.

`init` and `adopt` take `--store`, `--state-dir`, `--machine` (default `default`), and `--config-dir`. `discover` takes `--config-dir`. `plan` and `apply` take `--store`, `--state-dir`, and `--machine`.

## Folder store and Git backup

A folder store is a directory you can commit or copy. `init` creates:

| Path | Role |
| --- | --- |
| `~/.trousse/store/trousse.json` | Store id and creation time |
| `~/.trousse/store/shared/config.json` | Skills shared by every machine |
| `~/.trousse/store/shared/skills/` | Shared skill directories |
| `~/.trousse/store/machines/<machine-id>/config.json` | This machine's skills |
| `~/.trousse/store/machines/<machine-id>/skills/` | Machine-local skill directories |
| `~/.trousse/state/machine.json` | Harness paths and sync mode for this machine |

Edit those manifests in the UI, or edit the JSON, then `plan` and `apply`.

To version the store with Git, commit `~/.trousse/store`. Leave `~/.trousse/state` out of that repo: it holds `machine.json`, daemon state, and Hub credentials.

Move the shared and machine layers with a bundle. The bundle does not include `trousse.json`. Export on the source machine:

```sh
trousse export backup.trousse
```

Import on the destination machine, into a different store directory:

```sh
trousse import backup.trousse --store ~/trousse-restored
```

Importing that bundle straight back into the store you exported fails, because those files already exist. `--overwrite` replaces existing files in the destination. `export` includes `machines/` unless you pass `--include-machines=false`.

If a sync tool drops a conflicted copy in the store, `plan` and `adopt` stop until you remove it. `doctor` lists those files.

## Sync settings

Open **Sync** in the local `trousse ui` to see the saved mode and daemon status. In Folder mode, choose the store directory and use your own file sync tool if you want to share it. Keep the Trousse state directory outside that shared folder.

To join a Hub from the browser, enter the Hub URL, invite token, and machine ID from the Hub owner. The peer uses a separate cache. Switching back to Folder restores the previous machine ID and store path by default, and both directories stay in place. Restart the local UI and daemon to use the saved settings. If an older login service pins the store or machine, reinstall it without those overrides.

`trousse sync status` lists the saved settings and daemon status. `trousse sync folder` switches to Folder mode and accepts `--store PATH` to select a directory.

## Multi-machine Hub sync

Run a Hub on a trusted host. The owner passphrase comes from an environment variable:

```sh
TROUSSE_HUB_PASSPHRASE='choose-a-passphrase' trousse serve \
  --passphrase-env TROUSSE_HUB_PASSPHRASE --port 3141 --db ~/.trousse/hub.sqlite
```

`serve` hosts the same Web UI and API. It requires `--passphrase-env` unless you pass `--trust-localhost`. The default listen address is `0.0.0.0`. For a loopback-only setup, pass `--trust-localhost --host 127.0.0.1`. `--trust-localhost` requires a loopback bind, and it cannot be combined with `--public-origin` or `--trust-proxy`.

For remote access, terminate HTTPS in front of the Hub. Set `--public-origin https://hub.example` (the origin the Hub expects on requests) and `--public-url https://hub.example` (the URL returned to peers). Add `--trust-proxy` only when the reverse proxy connects from loopback and sets `X-Forwarded-Proto: https`.

Create an invite on the Hub host and join from the other machine:

```sh
trousse hub invite workstation-1 --db ~/.trousse/hub.sqlite
export TROUSSE_JOIN_TOKEN='INVITE_TOKEN'
trousse join https://hub.example --token-env TROUSSE_JOIN_TOKEN --machine workstation-1 --label "Workstation 1"
```

Keep the peer connected with a foreground daemon, which runs until you interrupt it:

```sh
trousse daemon start
```

Or register the login service instead (starts immediately on macOS and Linux; on Windows the logon task starts at your next logon, so use `trousse daemon start` for an immediate connection):

```sh
trousse daemon install
```

`printf '%s' "$TROUSSE_JOIN_TOKEN" | trousse join https://hub.example --token-stdin --machine workstation-1` reads the invite from stdin instead of the environment. Remote Hub URLs must be HTTPS. `--allow-insecure-remote` opts out of that check on a trusted network. Loopback URLs (`localhost`, `127.0.0.1`, `::1`) may use HTTP.

`trousse hub peers` lists peers. `trousse hub revoke MACHINE` revokes one. Pass `--hub-url https://hub.example` to run those commands against a remote Hub; that path reads the owner passphrase from `TROUSSE_HUB_PASSPHRASE`. Without `--hub-url`, they use `--db` (default `~/.trousse/hub.sqlite`).

A joined machine keeps a local cache of the store and reconnects through `trousse daemon start`. `trousse daemon install` keeps that daemon running at login.

## CLI reference

| Command | Purpose |
| --- | --- |
| `version`, `--version`, `-v`, `-V` | Print the version and exit |
| `--help`, `-h`, `help` | Print usage (`--help` / `-h` also work on any subcommand) |
| `init` | Create the store and merge newly discovered harnesses into `machine.json` |
| `discover` | Scan user config paths and supported native CLIs on this machine |
| `adopt ID [ID...]` | Copy those skills into the store. No ids adopts nothing. `--shared` writes the shared layer |
| `remap TARGET` | Point a harness at another config or skills directory (`--config`, `--skills`) |
| `effective` | Print the merged shared and machine configuration |
| `plan`, `status` | Show pending changes. `plan --json` includes `planDigest` |
| `apply` | Write the plan. `--digest PLAN_DIGEST` requires that digest. `--force` applies conflicts |
| `rollback APPLICATION_ID` | Undo one apply. The id is in the `apply` output |
| `doctor` | Report store and harness problems |
| `export FILE` | Write a `.trousse` bundle. `--include-machines=false` keeps only `shared/` |
| `import FILE` | Restore a bundle. `--overwrite` replaces existing files |
| `ui` | Local Web UI on `127.0.0.1:3141` (`--port`, `--open`). `--host` must be `127.0.0.1` |
| `daemon start` | Start the background sync daemon (`--port`) |
| `daemon stop`, `daemon status` | Stop the daemon, or print whether it is running |
| `daemon install`, `daemon uninstall` | Install or remove the login service. `install --dry-run` prints the unit |
| `serve` | Run a Hub and its Web UI |
| `join HUB_URL` | Pair this machine. Requires `--token-env ENV` or `--token-stdin` |
| `hub invite [MACHINE]` | Create an invite |
| `hub peers` | List peers |
| `hub revoke MACHINE` | Revoke one peer |

`trousse --help`, `trousse -h`, `trousse help`, and `trousse <command> --help` / `-h` print usage immediately without requiring positional arguments (for example, `trousse adopt --help` prints usage without adopting anything).

`--json` prints command results as JSON on stdout and errors as JSON on stderr. One command is an exception: `trousse ui` prints the bound URL as plain text (`http://127.0.0.1:3141`). `--version --json` prints `{"version":"..."}`.

Shared flags, on the commands that read a store:

| Flag | Default | Used by |
| --- | --- | --- |
| `--store PATH` | `~/.trousse/store` | `init`, `adopt`, `effective`, `plan`, `apply`, `status`, `doctor`, `export`, `import`, `ui`, `daemon`, `serve`, `join` |
| `--state-dir PATH` | `~/.trousse/state` | `init`, `adopt`, `remap`, `plan`, `apply`, `status`, `rollback`, `doctor`, `ui`, `daemon`, `serve`, `join` |
| `--machine ID` | `default` | `init`, `adopt`, `remap`, `effective`, `plan`, `apply`, `status`, `rollback`, `doctor`, `ui`, `daemon`, `serve`, `join` |
| `--config-dir PATH` | `$HOME` or `%USERPROFILE%` | `init`, `discover`, `adopt`, `ui` |

`ui` reads `--config-dir` when initializing a missing store and refreshing target paths. `discover` scans with `--config-dir`; `--store` and `--state-dir` do not change that scan. `remap` also accepts `--config` and `--skills`. `hub` accepts `--store`, `--state-dir`, `--machine`, and `--config-dir`, but it does not use them. It reads `--db`, `--hub-url`, and `--allow-insecure-remote`.

`serve` also accepts `--port`, `--host` (default `0.0.0.0`), `--db` (default `~/.trousse/hub.sqlite`), `--passphrase-env`, `--trust-localhost`, `--public-origin`, `--public-url`, and `--trust-proxy`.

`join` also accepts `--label` and `--allow-insecure-remote`.

## Build from source

Install [Bun](https://bun.sh), then:

```sh
git clone https://github.com/ethan-br/trousse.git
cd trousse
bun install --frozen-lockfile
bun run build:binary
./dist/trousse --version
```

`build:binary` builds the Web UI, embeds it, and compiles `dist/trousse`.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:web
bun run build:web
bun test
bun run build:binary
```

`bun run build:binary` embeds the built UI, compiles `dist/trousse`, and automatically restores the source stub when it finishes. `bun run scripts/embed-web.ts --reset` restores the stub manually if you ran `bun run embed:web` directly.

## Web UI workflow equivalents

| CLI workflow | Web UI |
| --- | --- |
| `init`, `discover`, `adopt [ID…] --shared` | The local launcher initializes a missing workspace. **Operations → Target paths** refreshes the saved target list and keeps existing mappings. **Discover and adopt** lets you select items and choose the shared or machine scope. |
| `remap TARGET --config PATH --skills PATH` | In the local workbench, open **Operations → Target paths → Remap**. Review and confirm the absolute paths before saving. A stale mapping must be reviewed again. |
| `effective --machine ID` | Select a machine and open **Operations → Effective config** to inspect the resolved skills, adapter settings, and which layer supplied them. |
| `plan`, `status`, `apply --digest DIGEST --force` | **Review & apply** shows the pending changes, warnings, conflicts, and digest. Confirm the reviewed plan. A conflicting plan requires a separate force confirmation, and the engine checks the reviewed digest again under its state lock. |
| `rollback APPLICATION_ID` | In **Review & apply → Application history**, select an application and confirm rollback. The history includes interrupted operations that can be recovered. The engine refuses to overwrite later changes. The CLI has no force rollback option. |
| `doctor` | **Doctor** reports diagnostics. Hub owners can select a peer for Doctor diagnostics. |
| `export FILE --include-machines=false`, `import FILE --overwrite` | **Export** includes machine scopes by default. Clear the checkbox for a shared-only bundle. **Import** accepts a file and requires confirmation before replacing existing paths. |
| `hub invite [MACHINE]`, `hub peers`, `hub revoke MACHINE` | Use **Peers** in the running Hub UI. Direct SQLite access via `--db` and scripted remote administration via `--hub-url` remain CLI workflows. |
| `join` and its label, token source, and transport flags | A running Hub issues invites in **Peers**. Use `join` on the joining machine to provide the token through stdin or the environment and establish the peer connection. |
| `ui --open --host --port`, `serve` and its listener, database, and reverse-proxy flags | Launcher and server settings must be supplied before a browser can connect. `--store`, `--state-dir`, `--machine`, and `--config-dir` select the relevant paths and identity at launch. |
| `daemon start\|stop\|status\|install\|uninstall --port --dry-run` | Use the terminal for daemon lifecycle actions and inspecting the generated service manifest. |
| `--json`, `help`, `--help`, `-h`, `version`, `--version`, `-v`, `-V` | Use the CLI for scripting output, command syntax, the version of the executable, and shell exit status. The UI displays operation results and errors in the active view. |

Use the local workbench on the machine that owns target paths for refresh and remap. To use reviewed force apply and application history from the Hub, update the peer's daemon to a release that supports those operations.
