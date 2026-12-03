# Trousse Reference

Looking to get started quickly? See the [README](../README.md).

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

Paths below use `~`. On Windows that is `%USERPROFILE%`. The default store is `~/.trousse/store`. Machine state and the vault key live in `~/.trousse/state`.

```sh
trousse init
trousse discover
trousse adopt example-mcp
```

`init` creates the store and records discovered harnesses in `machine.json`. Running it again is safe: the existing store stays, and harnesses that were not recorded yet are merged in. `discover` scans this machine's config and skills paths and the supported native CLIs on `PATH`. An installed CLI is listed even when it has no user config yet, using its default config and skills paths. It does not print skill or MCP ids. MCP ids come from the harness config files, and skill ids are the directory names under each printed skills path (or pick items with **Discover & adopt** in the Web UI).

Grok Build reads `config.toml` and `skills/` from `$GROK_HOME`, which defaults to `~/.grok`. Trousse also checks T3 Code's `~/.t3/userdata/settings.json` (or `$T3CODE_HOME/userdata/settings.json`) for Grok provider instances. This includes legacy Cursor-driver instances labeled “Grok Build.” Trousse uses a configured non-secret `GROK_HOME` for discovery and the instance's configured binary path when running `verify`. Standalone Cursor retains its own target at `~/.cursor/mcp.json` and `~/.cursor/skills`. Use **Refresh detected targets** in the local UI or run `trousse init` to add a discovered Grok profile to an existing machine configuration.

`adopt` copies the ids you name into the store. `trousse adopt` with no ids adopts nothing. Pass every id you want, for example `trousse adopt example-mcp other-skill`. `--shared` writes the shared layer instead of this machine only.

Review the plan before changing harness files:

```sh
trousse plan
```

`plan` prints the pending changes and leaves harness files untouched (it may initialize `~/.trousse/state/proxy.json` if a remote MCP requires the local proxy). When that plan is the one you want, write it:

```sh
trousse apply
```

With no conflicts, `apply` does not need `--digest`.

Check the result:

```sh
trousse doctor
trousse verify
```

`doctor` reports store problems and checks installed harness paths and configuration, including custom paths saved in `machine.json`. `verify` checks installed native harness CLIs, skips Antigravity and unsupported custom paths, and exits non-zero when a check fails. Missing native CLIs do not produce skipped results.

Scripts that must apply one exact plan can read `planDigest` from `trousse plan --json` and run `trousse apply --digest PLAN_DIGEST`. That apply refuses if the plan changed. `--force` applies when the plan lists conflicts.

`init` and `adopt` take `--store`, `--state-dir`, `--machine` (default `default`), and `--config-dir`. `discover` takes `--config-dir`. `plan` and `apply` take `--store`, `--state-dir`, and `--machine`.

## Folder store and Git backup

A folder store is a directory you can commit or copy. `init` creates:

| Path | Role |
| --- | --- |
| `~/.trousse/store/trousse.json` | Store id and creation time |
| `~/.trousse/store/shared/config.json` | Skills and MCPs shared by every machine |
| `~/.trousse/store/shared/skills/` | Shared skill directories |
| `~/.trousse/store/machines/<machine-id>/config.json` | This machine's skills and MCPs |
| `~/.trousse/store/machines/<machine-id>/skills/` | Machine-local skill directories |
| `~/.trousse/state/machine.json` | Harness paths and sync mode for this machine |

The encrypted vault is `~/.trousse/store/vault/vault.enc.json`. It is created on the first vault write (`vault set`, `trousse auth`, or a save in the Web UI), not by `init`. The key is not stored next to it.

Edit those manifests in the UI, or edit the JSON, then `plan` and `apply`.

To version the store with Git, commit `~/.trousse/store`. Leave `~/.trousse/state` out of that repo: it holds `machine.json`, the vault key fallback, daemon state, and Hub credentials. The encrypted vault file is inside the store; the key is not.

Do not commit or export the store until inline credentials are gone. Adopting an existing harness config copies native MCP `env` and `headers` values into the store manifests. Replace those with `env_refs`, `header_refs`, or `bearer_env`, and put the secret values in the vault first. A commit or `.trousse` bundle that still contains the inline values publishes them.

Move the shared and machine layers with a bundle. The bundle does not include `trousse.json` or the vault. Export on the source machine:

```sh
trousse export backup.trousse
```

Import on the destination machine, into a different store directory:

```sh
trousse import backup.trousse --store ~/trousse-restored
```

Importing that bundle straight back into the store you exported fails, because those files already exist. `--overwrite` replaces existing files in the destination. `export` includes `machines/` unless you pass `--include-machines=false`.

If a sync tool drops a conflicted copy in the store, `plan` and `adopt` stop until you remove it. `doctor` lists those files.

## Secrets, vault, and MCP proxy

Refer to credentials by name. The UI never returns secret values. `vault set` reads the value from stdin and strips one trailing newline. Do not put the secret in the command itself, or it lands in shell history. Prompt without echo, then clear the variable:

```bash
read -rs SECRET && printf '%s' "$SECRET" | trousse vault set API_KEY
unset SECRET
trousse vault list
```

A password manager or a secret file can feed stdin instead: `trousse vault set API_KEY < /path/to/secret-file`.

`vault status` reports whether the vault is unlocked. `vault delete NAME` removes one secret.

A stdio MCP names those secrets in `env_refs` on its manifest entry:

```json
{
  "mcps": {
    "example": {
      "command": "npx",
      "args": ["-y", "some-mcp"],
      "env_refs": ["API_KEY"]
    }
  }
}
```

`apply` rewrites that server so the harness starts `trousse exec <id> --adapter <harness> --trousse-managed`. `exec` loads `env_refs` from the vault—falling back to the shell environment when the vault is missing, locked, or lacks a secret—and starts the command. `trousse exec <id>` (with optional `--adapter <harness>`) runs the server the same way yourself.

A streamable-HTTP remote MCP (`transport: "streamable-http"`, or omit `transport`) that Trousse should authenticate sets `oauth.mode` to `"proxy"`, or uses `header_refs` or `bearer_env` (legacy `transport: "sse"` servers cannot be proxy-wired and are refused during `plan`):

```json
{
  "mcps": {
    "remote": {
      "url": "https://mcp.example/mcp",
      "header_refs": { "X-Api-Key": "API_KEY" },
      "oauth": { "mode": "proxy" }
    }
  }
}
```

`apply` points those entries at the local HTTP proxy. The proxy listens on `127.0.0.1:3142` by default, and its bearer token is stored in the state directory. Start it in the foreground. This process keeps running until you interrupt it:

```sh
trousse daemon start
```

Or install it as a login service (macOS LaunchAgent, systemd user service, or a Windows logon task). On macOS and Linux this registers and starts the service right away; on Windows it registers a logon task that runs at your next logon (use `trousse daemon start` if you need it running immediately):

```sh
trousse daemon install
```

`--port` selects another port. `daemon status` and `daemon stop` inspect or stop the running proxy. `daemon install --dry-run` prints the service file without installing it.

`trousse auth MCP_ID` (with optional `--adapter ID` for adapter-specific overrides) runs Trousse-managed PKCE login for an OAuth MCP. The proxy refreshes expiring credentials. Hub peers coordinate those refresh leases. Native OAuth still works when a harness logs in itself. Antigravity has no native OAuth; use proxy-managed auth for it.

The vault key is stored in the macOS Keychain, Linux Secret Service, or Windows DPAPI. During initial provisioning, if Linux Secret Service is unavailable or the macOS `security` executable is missing, Trousse writes a mode `0600` key file under `~/.trousse/state/keychain`. Once a native backend is selected, a later outage returns an error instead of switching to the file backend. `TROUSSE_VAULT_KEY`, when set, is used instead of the stored key. `trousse vault key` prints the key. Store that output safely; it decrypts `vault/vault.enc.json`.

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
| `adopt ID [ID...]` | Copy those skills and MCPs into the store. No ids adopts nothing. `--shared` writes the shared layer |
| `remap TARGET` | Point a harness at another config or skills directory (`--config`, `--skills`) |
| `effective` | Print the merged shared and machine configuration |
| `plan`, `status` | Show pending changes. `plan --json` includes `planDigest` |
| `apply` | Write the plan. `--digest PLAN_DIGEST` requires that digest. `--force` applies conflicts |
| `rollback APPLICATION_ID` | Undo one apply. The id is in the `apply` output |
| `doctor` | Report store and harness problems |
| `verify` | Check installed native harness CLIs. Skips Antigravity and unsupported custom paths. Exit status is 1 when a check fails |
| `export FILE` | Write a `.trousse` bundle. `--include-machines=false` keeps only `shared/` |
| `import FILE` | Restore a bundle. `--overwrite` replaces existing files |
| `ui` | Local Web UI on `127.0.0.1:3141` (`--port`, `--open`). `--host` must be `127.0.0.1` |
| `daemon start` | Start the MCP proxy. Default port is `3142` (`--port`) |
| `daemon stop`, `daemon status` | Stop the proxy, or print whether it is running |
| `daemon install`, `daemon uninstall` | Install or remove the login service. `install --dry-run` prints the unit |
| `exec MCP [--adapter ID]` | Run a stdio MCP with vault `env_refs` filled in |
| `auth MCP [--adapter ID]` | Start Trousse-managed OAuth for one remote MCP |
| `vault set NAME` | Store a secret read from stdin |
| `vault delete NAME` | Delete a secret |
| `vault list`, `vault status`, `vault key` | List secret names, show unlock state, or print the recovery key |
| `serve` | Run a Hub and its Web UI |
| `join HUB_URL` | Pair this machine. Requires `--token-env ENV` or `--token-stdin` |
| `hub invite [MACHINE]` | Create an invite |
| `hub peers` | List peers |
| `hub revoke MACHINE` | Revoke one peer |

`trousse --help`, `trousse -h`, `trousse help`, and `trousse <command> --help` / `-h` print usage immediately without requiring positional arguments (for example, `trousse exec --help` prints usage and does not start the server).

`--json` prints command results as JSON on stdout and errors as JSON on stderr. Two commands are exceptions: `trousse ui` prints the bound URL as plain text (`http://127.0.0.1:3141`), and `trousse exec` passes through the child process's stdout and stderr (CLI argument or setup errors before spawning still print JSON on stderr). `--version --json` prints `{"version":"..."}`.

Shared flags, on the commands that read a store:

| Flag | Default | Used by |
| --- | --- | --- |
| `--store PATH` | `~/.trousse/store` | `init`, `adopt`, `effective`, `plan`, `apply`, `status`, `doctor`, `export`, `import`, `ui`, `daemon`, `auth`, `exec`, `vault`, `serve`, `join` |
| `--state-dir PATH` | `~/.trousse/state` | `init`, `adopt`, `remap`, `plan`, `apply`, `status`, `rollback`, `doctor`, `verify`, `ui`, `daemon`, `auth`, `exec`, `vault`, `serve`, `join` |
| `--machine ID` | `default` | `init`, `adopt`, `remap`, `effective`, `plan`, `apply`, `status`, `rollback`, `doctor`, `verify`, `ui`, `daemon`, `auth`, `exec`, `serve`, `join` |
| `--config-dir PATH` | `$HOME` or `%USERPROFILE%` | `init`, `discover`, `adopt`, `ui` |

`ui` reads `--config-dir` when initializing a missing store and refreshing target paths. `auth`, `exec`, and `vault` accept `--config-dir` and ignore it. `discover` scans with `--config-dir`; `--store` and `--state-dir` do not change that scan. `remap` also accepts `--config` and `--skills`. `hub` accepts `--store`, `--state-dir`, `--machine`, and `--config-dir`, but it does not use them. It reads `--db`, `--hub-url`, and `--allow-insecure-remote`.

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
| `effective --machine ID` | Select a machine and open **Operations → Effective config** to inspect the resolved skills, MCPs, adapter settings, and which layer supplied them. The browser response redacts recognized credentials. |
| `plan`, `status`, `apply --digest DIGEST --force` | **Review & apply** shows the pending changes, warnings, conflicts, and digest. Confirm the reviewed plan. A conflicting plan requires a separate force confirmation, and the engine checks the reviewed digest again under its state lock. |
| `rollback APPLICATION_ID` | In **Review & apply → Application history**, select an application and confirm rollback. The history includes interrupted operations that can be recovered. The engine refuses to overwrite later changes. The CLI has no force rollback option. |
| `doctor`, `verify` | **Doctor** reports diagnostics and local proxy status. **Run native verify** in the local workbench reports verified, failed, and skipped targets. Hub owners can select a peer for Doctor diagnostics. |
| `export FILE --include-machines=false`, `import FILE --overwrite` | **Export** includes machine scopes by default. Clear the checkbox for a shared-only bundle. **Import** accepts a file and requires confirmation before replacing existing paths. |
| `vault status\|list\|set\|delete`, `auth MCP --adapter ID` | **Vault & auth** manages secret names and values and starts OAuth, including adapter-specific entries. Use `vault key` at the terminal for recovery key export. |
| `hub invite [MACHINE]`, `hub peers`, `hub revoke MACHINE` | Use **Peers** in the running Hub UI. Direct SQLite access via `--db` and scripted remote administration via `--hub-url` remain CLI workflows. |
| `join` and its label, token source, and transport flags | A running Hub issues invites in **Peers**. Use `join` on the joining machine to provide the token through stdin or the environment and establish the peer connection. |
| `ui --open --host --port`, `serve` and its listener, database, and proxy flags | Launcher and server settings must be supplied before a browser can connect. `--store`, `--state-dir`, `--machine`, and `--config-dir` select the relevant paths and identity at launch. |
| `daemon start\|stop\|status\|install\|uninstall --port --dry-run` | **Doctor** shows whether the local MCP proxy is running. Use the terminal for lifecycle actions and inspecting the generated service manifest. |
| `exec MCP --adapter ID --trousse-managed` | Configure MCPs in the workbench and apply them to harnesses. Stdio execution takes place in the harness or in a terminal, and Trousse generates its managed wiring. |
| `--json`, `help`, `--help`, `-h`, `version`, `--version`, `-v`, `-V` | Use the CLI for scripting output, command syntax, the version of the executable, and shell exit status. The UI displays operation results and errors in the active view. |

Use the local workbench on the machine that owns target paths for refresh, remap, and native verification. To use reviewed force apply and application history from the Hub, update the peer's daemon to a release that supports those operations.
