# Trousse

Trousse keeps skills and MCP server configuration in one store and applies it to Claude Code, Codex, Cursor, OpenCode, and Antigravity (including T3 Code Antigravity providers). A local Web UI edits that store. An encrypted vault and local proxy supply credentials to MCP servers, and an optional Hub syncs the store across machines.

## Install

macOS and Linux:

```sh
curl -fsSL https://raw.githubusercontent.com/ethan-br/trousse/main/scripts/install.sh | sh
```

Windows (PowerShell):

```powershell
irm https://raw.githubusercontent.com/ethan-br/trousse/main/scripts/install.ps1 | iex
```

`TROUSSE_VERSION` selects a release. `TROUSSE_INSTALL_DIR` selects the install directory. Set `GITHUB_TOKEN` or `GH_TOKEN` when the repository is private.

Prebuilt binaries for `darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, and `windows-x64` are on the [GitHub Releases](https://github.com/ethan-br/trousse/releases) page, with `SHA256SUMS.txt`.

Confirm the binary is on your `PATH`:

```sh
trousse --version
```

`trousse -v` prints the same version. Building from source is covered at the bottom.

## Quickstart

Paths below use `~`. On Windows that is `%USERPROFILE%`. The default store is `~/.trousse/store`. Machine state and the vault key live in `~/.trousse/state`.

### Option A: Web UI (recommended)

```sh
trousse ui --open
```

The first run creates `~/.trousse/store` and `~/.trousse/state` if they are missing, then opens the UI at `http://127.0.0.1:3141`. The UI lists the harnesses installed on this machine. Adopt the skills and MCPs you want, review the plan, and apply it.

The UI listens on `127.0.0.1` only. `--port` changes the port (default `3141`). `--host` accepts only `127.0.0.1`.

### Option B: CLI

```sh
trousse init
trousse discover
trousse adopt
trousse plan
trousse apply
```

`init` creates the store and records discovered harnesses in `machine.json`. Running it again is safe: the existing store stays, and harnesses that were not recorded yet are merged in. `discover` scans the harnesses on this machine. `adopt` copies their skills and MCPs into the store (pass ids to limit the set; `--shared` writes the shared layer instead of this machine only). `plan` shows the pending changes. `apply` writes them. With no conflicts, `apply` does not need `--digest`.

Check the result:

```sh
trousse doctor
trousse verify
```

`doctor` reports store and harness problems. `verify` runs each harness's own check and exits non-zero if one fails.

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

The encrypted vault is `~/.trousse/store/vault/vault.enc.json`. It is created on the first `vault set`, not by `init`. The key is not stored next to it.

Edit those manifests in the UI, or edit the JSON, then `plan` and `apply`.

To version the store with Git, commit `~/.trousse/store`. Leave `~/.trousse/state` out of that repo: it holds `machine.json`, the vault key fallback, daemon state, and Hub credentials. The encrypted vault file is inside the store; the key is not.

Move the shared and machine layers with a bundle. The bundle does not include `trousse.json` or the vault:

```sh
trousse export backup.trousse
trousse import backup.trousse
```

`export` includes `machines/` unless you pass `--include-machines=false`. `import` refuses to replace existing files unless you pass `--overwrite`.

`trousse import-fleet REPO` copies an existing Fleet repository into the store. `--private DIR` merges that machine's private Fleet data. `--machine` selects the Fleet machine id (default `default`).

If a sync tool drops a conflicted copy in the store, `plan` and `adopt` stop until you remove it. `doctor` lists those files.

## Secrets, vault, and MCP proxy

Refer to credentials by name. The UI never returns secret values. `vault set` reads the value from stdin and strips one trailing newline, so it does not have to appear in shell history:

```sh
printf '%s' 'secret-value' | trousse vault set API_KEY
trousse vault list
```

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

`apply` rewrites that server so the harness starts `trousse exec <id>`. `exec` loads `env_refs` from the vault and starts the command. `trousse exec <id>` does the same thing when you want to run the server yourself.

A remote MCP that Trousse should authenticate sets `oauth.mode` to `"proxy"`, or uses `header_refs` or `bearer_env`:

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

`apply` points those entries at the local HTTP proxy. The proxy listens on `127.0.0.1:3142` by default, and its bearer token is stored in the state directory. Start it in the foreground, or install it as a login service (macOS LaunchAgent, systemd user service, or a Windows logon task):

```sh
trousse daemon start
trousse daemon install
```

`--port` selects another port. `daemon status` and `daemon stop` inspect or stop the running proxy. `daemon install --dry-run` prints the service file without installing it.

`trousse auth MCP_ID` runs Trousse-managed PKCE login for an OAuth MCP. The proxy refreshes expiring credentials. Hub peers coordinate those refresh leases. Native OAuth still works when a harness logs in itself. Antigravity has no native OAuth; use proxy-managed auth for it.

The vault key is stored in the macOS Keychain, Linux Secret Service, or Windows DPAPI. On macOS and Linux, if that backend is unavailable, Trousse writes a mode `0600` key file under `~/.trousse/state/keychain`. `TROUSSE_VAULT_KEY`, when set, is used instead of the stored key. `trousse vault key` prints the key. Store that output safely; it decrypts `vault/vault.enc.json`.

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
trousse daemon start
```

`printf '%s' "$TROUSSE_JOIN_TOKEN" | trousse join https://hub.example --token-stdin --machine workstation-1` reads the invite from stdin instead of the environment. Remote Hub URLs must be HTTPS. `--allow-insecure-remote` opts out of that check on a trusted network. Loopback URLs (`localhost`, `127.0.0.1`, `::1`) may use HTTP.

`trousse hub peers` lists peers. `trousse hub revoke MACHINE` revokes one. Pass `--hub-url https://hub.example` to run those commands against a remote Hub; that path reads the owner passphrase from `TROUSSE_HUB_PASSPHRASE`. Without `--hub-url`, they use `--db` (default `~/.trousse/hub.sqlite`).

A joined machine keeps a local cache of the store and reconnects through `trousse daemon start`. `trousse daemon install` keeps that daemon running at login.

## CLI reference

| Command | Purpose |
| --- | --- |
| `--version`, `-v` | Print the version and exit |
| `--help`, `-h`, `help` | Print help and exit |
| `init` | Create the store and merge newly discovered harnesses into `machine.json` |
| `discover` | Scan harnesses on this machine |
| `adopt [ID...]` | Copy discovered skills and MCPs into the store. `--shared` writes the shared layer |
| `remap TARGET` | Point a harness at another config or skills directory (`--config`, `--skills`) |
| `effective` | Print the merged shared and machine configuration |
| `plan`, `status` | Show pending changes. `plan --json` includes `planDigest` |
| `apply` | Write the plan. `--digest PLAN_DIGEST` requires that digest. `--force` applies conflicts |
| `rollback APPLICATION_ID` | Undo one apply. The id is in the `apply` output |
| `doctor` | Report store and harness problems |
| `verify` | Run each harness check. The exit status is 1 when a check fails |
| `export FILE` | Write a `.trousse` bundle. `--include-machines=false` keeps only `shared/` |
| `import FILE` | Restore a bundle. `--overwrite` replaces existing files |
| `import-fleet REPO` | Migrate a Fleet repository. `--private DIR` adds that machine's private data |
| `ui` | Local Web UI on `127.0.0.1:3141` (`--port`, `--open`). `--host` must be `127.0.0.1` |
| `daemon start` | Start the MCP proxy. Default port is `3142` (`--port`) |
| `daemon stop`, `daemon status` | Stop the proxy, or print whether it is running |
| `daemon install`, `daemon uninstall` | Install or remove the login service. `install --dry-run` prints the unit |
| `exec MCP` | Run a stdio MCP with vault `env_refs` filled in |
| `auth MCP` | Start Trousse-managed OAuth for one remote MCP |
| `vault set NAME` | Store a secret read from stdin |
| `vault delete NAME` | Delete a secret |
| `vault list`, `vault status`, `vault key` | List secret names, show unlock state, or print the recovery key |
| `serve` | Run a Hub and its Web UI |
| `join HUB_URL` | Pair this machine. Requires `--token-env ENV` or `--token-stdin` |
| `hub invite [MACHINE]` | Create an invite |
| `hub peers` | List peers |
| `hub revoke MACHINE` | Revoke one peer |

Every command accepts `--help` / `-h` and `--json`. `--json` prints JSON on stdout, and errors as JSON on stderr.

Shared flags, on the commands that read a store:

| Flag | Default | Used by |
| --- | --- | --- |
| `--store PATH` | `~/.trousse/store` | `init`, `adopt`, `effective`, `plan`, `apply`, `status`, `doctor`, `export`, `import`, `import-fleet`, `ui`, `daemon`, `auth`, `exec`, `vault`, `serve`, `join` |
| `--state-dir PATH` | `~/.trousse/state` | `init`, `adopt`, `remap`, `plan`, `apply`, `status`, `rollback`, `doctor`, `verify`, `ui`, `daemon`, `auth`, `exec`, `vault`, `serve`, `join` |
| `--machine ID` | `default` | `init`, `adopt`, `remap`, `effective`, `plan`, `apply`, `status`, `rollback`, `doctor`, `verify`, `import-fleet`, `ui`, `daemon`, `auth`, `exec`, `serve`, `join` |
| `--config-dir PATH` | `$HOME` or `%USERPROFILE%` | `init`, `discover`, `adopt`, `auth`, `exec`, `vault` |

`discover` accepts `--config-dir` and not the other path flags. `remap` also accepts `--config` and `--skills`. `hub` accepts `--db`, `--hub-url`, and `--allow-insecure-remote`, not the store flags.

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

`bun run embed:web` embeds the built UI in the daemon package. `bun run scripts/embed-web.ts --reset` restores the source stub after a local binary build.

## License

MIT. See [LICENSE](LICENSE).
