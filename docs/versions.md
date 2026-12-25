# Versions

Checked on 2026-11-30 (`npm view <pkg> version`, `--version`).
Pinned exactly, so builds are reproducible.

| Component | Version | Why |
|---|---|---|
| Node.js | 24.18.0 | Current LTS line on this machine; native `fetch`, `import.meta.dirname`. |
| pnpm | 11.22.0 | Package manager per concept. |
| TypeScript | 7.0.2 | Latest stable. Type-check only (`noEmit`), `moduleResolution: bundler` because `codex app-server generate-ts` emits extensionless imports. |
| tsx | 4.23.15 | Runs TypeScript directly in development and tests, no build step. |
| @types/node | 26.6.11 | Latest. |
| @anthropic-ai/claude-agent-sdk | 0.3.332 | Latest. Its bundled Claude Code is 2.1.332, identical to the installed CLI, which allows `mcpServersDelivery: "initialize"`. Keep SDK and CLI versions in step (see report). |
| Claude Code CLI (installed) | 2.1.332 | Used via `pathToClaudeCodeExecutable` = `which claude`. |
| Codex CLI (installed) | 0.164.0 | `codex app-server` (experimental). Types generated per version into `server/src/runtime/codex-types/` (git-ignored, regenerate with `codex app-server generate-ts --out server/src/runtime/codex-types`). |
| @modelcontextprotocol/sdk | 1.32.2 | Latest. Hub tool (streamable HTTP) and probe server (stdio). |
| zod | 4.6.7 | Latest. Tool input schemas for the MCP SDK. |

Not used yet: `@agentclientprotocol/sdk` 0.x (Gemini runs through a small ACP client of its own).

## Phase 1.1 (checked 2026-11-30)

| Component | Version | Why |
|---|---|---|
| Rust (rustup, minimal profile) | 1.100.1 | Required by Tauri. |
| Tauri CLI / API | 2.13.0 | Desktop shell (concept 3.1). Plugins avoided: folder picker via `osascript`, links via `open` (the dialog plugin's GTK deps conflicted with tauri 2.13). |
| React | 19.3.1 | UI. |
| Vite | 8.4.0 | Dev server and bundler. |
| Tailwind CSS | 4.3.5 | Styling for shadcn/ui. |
| shadcn CLI | 4.23.1 | Preset `nova`, Base UI primitives; `message` and `message-scroller` chat blocks. |
| i18next / react-i18next | latest at install | DE/EN UI texts (concept 3.15). |
| ws | 8.23.1 | WebSocket server. |
| esbuild | 0.28.2 | Bundles the server into one ESM file for the app. |
| Node.js (bundled in the app) | 24.18.0 darwin-arm64 | Official build, SHA-256 checked against nodejs.org. Runs the server as a LaunchAgent. SQLite via built-in `node:sqlite` (FTS5 available), so no native modules. |
