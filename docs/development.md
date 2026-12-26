# Development

## Repository layout

```
server/            hub and host (one process; BUSTLEBOX_MODE=host on other computers)
  src/hub-main.ts    hub: wires database, sessions, routines, summaries, backups, API
  src/host-main.ts   host-only mode: connects to a hub and runs its agents
  src/sessions.ts    seats, sessions, turns, routing of @mentions, context for new sessions
  src/prompts.ts     base prompt and workspace prompt (code-owned, English)
  src/hub-mcp.ts     the hub's MCP tools for agents
  src/summaries.ts   follow-up: project summaries and memory proposals
  src/routines.ts    scheduler and routine runs
  src/workspace*.ts  agent workspaces: layout, move, delete, archive
  src/devices.ts     pairing, device tokens, Tailscale discovery and certificates
  src/runtime/       Claude Agent SDK, codex app-server and Gemini ACP adapters; accesses
  src/hosts/         local and remote hosts, host protocol
  src/db/            SQLite schema (migrations) and queries
  src/api/           REST + WebSocket API, web app serving
  src/protocol.ts    wire types shared with the app (dependency-free)
  test/              end-to-end and unit tests
app/               Tauri 2 + React app (desktop window and phone web app)
  src/components/    UI; src/i18n.ts holds all texts (German and English)
  src-tauri/         native shell: service install, updater, Keychain
scripts/           build helpers (resources, DMG)
docs/              this documentation
```

The server is TypeScript run directly with `tsx` in development and bundled into a single
`server.mjs` for release. `protocol.ts` is the contract between server and app.

## Run

```bash
pnpm install
cd server && codex app-server generate-ts --out src/runtime/codex-types   # once per Codex version
pnpm --filter @bustlebox/server dev        # server on :47800, data in ~/Library/Application Support/Bustlebox
VITE_BUSTLEBOX_TOKEN=$(cat ~/Library/Application\ Support/Bustlebox/token) pnpm --filter @bustlebox/app dev   # browser UI on :1420
cd app && pnpm tauri dev                   # desktop window against the hand-started server
```

Use `BUSTLEBOX_DATA_DIR` and `BUSTLEBOX_PORT` to run a second, throwaway instance next to
an installed one. Never restart the installed service while an agent is working on it: the
running turn is cut off.

## Test

The end-to-end tests start a throwaway server with its own data folder and use the real
CLIs with your real logins.

```bash
server/test/run-e2e.sh claude      # basic flow per runtime (also: codex, gemini)
server/test/run-e2e.sh routines    # schedules, reporting, creation from chat, missed runs
server/test/run-e2e.sh agents      # hub + second host: guests across computers, accesses
server/test/run-e2e.sh <suite>     # guest, modes, round, memory, workspace, knowledge, trust,
                                   # social, gemini-rules, hosts, migrate, settings, share-port, documents
node_modules/.bin/tsx server/test/e2e-restart.ts   # a restart cuts off an answer; the request is sent again
node_modules/.bin/tsx server/test/e2e-slots.ts     # an idle session makes room at the session limit and resumes later
node_modules/.bin/tsx server/test/unit-workspace.ts
pnpm --filter @bustlebox/server typecheck && pnpm --filter @bustlebox/app typecheck
```

## Build

```bash
# --remap-path-prefix keeps local paths (home folder, cargo registry) out of the binary.
cd app && RUSTFLAGS="--remap-path-prefix=$HOME=~" pnpm tauri build --bundles app
scripts/make-dmg.sh
```

The release app copies `node` and `server.mjs` to
`~/Library/Application Support/Bustlebox/runtime/` and registers the LaunchAgent
`app.bustlebox.server`. Uninstall the service:

```bash
launchctl bootout gui/$(id -u)/app.bustlebox.server
rm ~/Library/LaunchAgents/app.bustlebox.server.plist
```

## Release

The app version lives in `app/src-tauri/tauri.conf.json`. `scripts/make-dmg.sh` signs and
notarizes the DMG when a Developer ID is available and builds the update package: the app
as `.app.tar.gz`, signed with the updater key from the Keychain (`bustlebox-updater-key`),
plus `latest.json`.

The in-app updater asks the endpoint in `tauri.conf.json`: the latest GitHub release,
`releases/latest/download/latest.json`. A fork changes that entry (and the updater public
key) to its own.

```bash
GITHUB_RELEASE=1 scripts/make-dmg.sh   # create GitHub release v<version>
                                       # (DMG, update package, latest.json; needs gh)
```

The DMG attached to the release is what people download on first install; the update
package and `latest.json` serve the in-app updater afterwards.

`GITHUB_REPO` overrides the repository (default `andystrobel/bustlebox`). Optionally,
`UPDATE_DIR=<served folder> UPDATE_BASE_URL=<its address>` also copies the update to a
self-hosted folder (for builds that list such a server as an extra endpoint).

### Test channel for your own Macs

To try a version on your own machines before everyone gets it, give those Macs their own
update address: put it as the first line of
`~/Library/Application Support/Bustlebox/update-endpoint.txt` (https only; lines starting
with `#` are ignored). The app asks that address first and falls back to the GitHub address.
Then publish test builds (e.g. version `0.6.75-test.1`) only to that folder:

```bash
UPDATE_DIR=<served folder> UPDATE_BASE_URL=<its address> scripts/make-dmg.sh
```

When the version is stable, build it without the suffix and publish it with
`GITHUB_RELEASE=1` *and* `UPDATE_DIR`, so the test Macs move on to it too. A final version
is always newer than its test versions. Updates stay signed with the updater key, so the
own address cannot deliver anything else.

## Conventions

- **Docs travel with the code.** A change to behaviour described in `docs/` updates the
  document in the same commit; a new feature gets its section.
- Code, comments, prompts and docs are in English; UI texts live in `app/src/i18n.ts` in
  German and English.
- Database changes are new entries at the end of `MIGRATIONS` in `server/src/db/database.ts`;
  never edit an existing one.
- Dependencies are pinned exactly; record why in [versions.md](versions.md).
