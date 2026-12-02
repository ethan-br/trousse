# Trousse

Trousse keeps AI harness skills and MCP server configuration in one versionable store. It can write changes into Claude Code, Codex, Cursor, OpenCode, and Antigravity configuration, run stdio MCPs through a local proxy, encrypt shared credentials, and synchronize machines through a Hub.

## Quickstart

Build from source with [Bun](https://bun.sh):

```sh
bun install
bun run build:binary
./dist/trousse init
./dist/trousse ui --open
```

The default store is `~/.trousse/store`; machine state and vault key material live under `~/.trousse/state`. Pass `--store PATH`, `--state-dir PATH`, `--config-dir PATH`, or `--machine ID` to select other locations. The UI binds to `127.0.0.1`.

## Folder workflow

A folder store is a directory that can be backed up or versioned with Git. `init` creates shared and machine manifests. Add skills and MCP entries through the UI or edit `shared/config.json` and `machines/<machine-id>/config.json`, then review and apply the plan:

```sh
trousse discover
trousse adopt example-mcp
trousse plan
trousse apply --digest PLAN_DIGEST
trousse doctor
trousse verify
```

Use `trousse export backup.trousse` and `trousse import backup.trousse` to move store contents. `trousse import-fleet REPO` migrates an existing Fleet repository; `--private DIR` includes a machine's private Fleet data.

## Hub workflow

Start a Hub on a trusted host. Set its owner passphrase through an environment variable:

```sh
TROUSSE_HUB_PASSPHRASE='choose-a-passphrase' trousse serve \
  --passphrase-env TROUSSE_HUB_PASSPHRASE --port 3141 --db ~/.trousse/hub.sqlite
```

For a loopback-only trusted setup, use `--trust-localhost --host 127.0.0.1`. For remote access, put the Hub behind HTTPS and configure `--public-origin https://hub.example` and `--public-url https://hub.example`; add `--trust-proxy` only when the reverse proxy connects from loopback and sets `X-Forwarded-Proto: https`.

Create an invite on the Hub host and join a machine with the returned token:

```sh
trousse hub invite workstation-1 --db ~/.trousse/hub.sqlite
export TROUSSE_JOIN_TOKEN='INVITE_TOKEN'
trousse join https://hub.example --token-env TROUSSE_JOIN_TOKEN --machine workstation-1 --label "Workstation 1"
trousse daemon start
```

For scripts, `printf '%s' "$TROUSSE_JOIN_TOKEN" | trousse join https://hub.example --token-stdin ...` also reads the invite without putting it in process arguments. The legacy `--token INVITE_TOKEN` option remains supported. Remote Hub URLs require HTTPS; `--allow-insecure-remote` explicitly opts out for trusted networks.

`trousse hub peers` lists registered peers and `trousse hub revoke MACHINE` revokes one. Hub mode mounts the same Web UI and API behind Hub owner-session and CSRF checks. Peer machines keep a local cache and reconnect to synchronize it.

## MCP authentication and proxy

Configure an MCP with either stdio (`command`, `args`, `env_refs`) or a remote `url`. Put credential values in the encrypted vault, then refer to their names from configuration. The UI never returns secret values. To set one without placing it in shell history or process arguments:

```sh
printf '%s' 'secret-value' | trousse vault set API_KEY
trousse vault list
```

For stdio servers, `trousse exec MCP_ID` resolves declared environment references from the vault and starts the command. OAuth-enabled remote MCPs can use Trousse-managed PKCE authentication with `trousse auth MCP_ID`; the local HTTP proxy refreshes expiring credentials and Hub peers can coordinate refresh leases. Native OAuth remains available when a harness manages its own login.

The vault encryption key is stored by the platform keychain when available, with a permission-restricted local fallback. `trousse vault key` displays the key for recovery; store it securely.

## CLI reference

| Command | Purpose |
| --- | --- |
| `init`, `discover`, `adopt`, `remap` | Set up the store and integrate discovered harness content |
| `effective`, `plan`, `apply`, `status`, `rollback` | Inspect, apply, and undo configuration changes |
| `doctor`, `verify` | Diagnose store and harness configuration |
| `export FILE`, `import FILE`, `import-fleet REPO` | Back up, restore, or migrate a store |
| `ui [--port N] [--host 127.0.0.1] [--open]` | Run the local Web UI |
| `daemon start\|stop\|status\|install\|uninstall` | Manage the local MCP proxy daemon |
| `auth MCP`, `exec MCP` | Authenticate or run one configured MCP |
| `vault status\|key\|set NAME\|delete NAME\|list` | Manage encrypted credentials |
| `serve`, `join`, `hub invite\|peers\|revoke` | Run a Hub, pair peers, and manage the Hub database |

Most store commands accept `--store`, `--state-dir`, `--config-dir`, `--machine`, and `--json`. `serve` also accepts `--port`, `--host`, `--db`, `--passphrase-env`, `--trust-localhost`, `--public-origin`, `--public-url`, and `--trust-proxy`.

## Development

```sh
bun install --frozen-lockfile
bun run typecheck
bun run typecheck:web
bun run build:web
bun test
bun run build:binary
```

`bun run embed:web` embeds the built SPA in the daemon package. `bun run scripts/embed-web.ts --reset` restores the small source stub after local binary builds.

## License

MIT. See [LICENSE](LICENSE).
