# How it works

Bustlebox has three parts: the **app** you look at, the **hub** that stores everything and
the **hosts** that run agents. On a single Mac all three are on that Mac.

```
 ┌──────────────┐   ┌──────────────┐   ┌──────────────┐
 │ Desktop app  │   │ Desktop app  │   │  Phone (web) │      clients
 └──────┬───────┘   └──────┬───────┘   └──────┬───────┘
        │ REST + WebSocket (Tailscale)        │
 ┌──────▼─────────────────────────────────────▼───────┐
 │ Hub  (server, one per installation)                │
 │ SQLite · files · routines · summaries · backups    │
 │ hub MCP tools · session routing · push             │
 └──────┬──────────────────────────────┬──────────────┘
        │ local                        │ host protocol (WebSocket)
 ┌──────▼───────┐               ┌──────▼───────┐
 │ Host (hub's  │               │ Host (other  │            run agents
 │ own computer)│               │ computer)    │
 │ Claude Code  │               │ Codex …      │
 └──────────────┘               └──────────────┘
```

## Components

| Part | Code | Role |
|---|---|---|
| **App** | `app/` (Tauri 2 + React) | The UI. The same React build is served by the hub as a web app for the phone and browsers. The desktop app also installs and updates the service. |
| **Hub** | `server/src/hub-main.ts` | The single source of truth: agents, projects, messages, memory, routines, files, devices. Decides what runs where, routes `@mentions`, runs the scheduler, the follow-up summaries and the nightly backup. Listens on `127.0.0.1:47800` and, when sharing is on, on its Tailscale address. |
| **Host** | `server/src/host-main.ts`, `server/src/hosts/` | Runs agent sessions on one computer: starts the CLI, owns the agents' workspaces on that computer, inspects folders, shares files. The hub is always a host too; other computers run the same server with `BUSTLEBOX_MODE=host` and connect to the hub. |
| **Runtimes** | `server/src/runtime/` | Adapters that drive the CLIs: Claude Code through the Claude Agent SDK, Codex through `codex app-server`, Gemini CLI through the Agent Client Protocol (ACP). |

The release app ships `node` and the bundled server (`server.mjs`) and runs them as the
LaunchAgent `app.bustlebox.server` (inside "Bustlebox Service.app", so macOS shows it as
Bustlebox when asking for permissions). The service keeps running when the window is closed,
so routines and agents keep working.

## What happens when you send a message

1. The app posts the message to the hub. The hub stores it and decides who answers: the
   agents mentioned with `@Name`, otherwise the project's owner.
2. The hub finds or starts a **session** for that agent in that project (a *seat*) on the
   agent's host. A session is resumed if it is recent (used within 12 hours) and its CLI
   and folder are unchanged; otherwise a fresh one starts.
3. For a fresh session the hub assembles the context: base prompt, the agent's
   instructions, workspace, project instructions, core memory and the project summary (see [Agents](agents.md#what-an-agent-knows-when-a-session-starts)).
4. The host starts the CLI in the project's folder (or the agent's workspace folder) with
   the hub's MCP server attached, so the agent can use memory, projects, routines and file
   sharing.
5. Output streams back to the hub as events and from there to every connected client over
   WebSocket. Tool calls that need approval appear as cards in the chat.
6. When the agent's reply mentions another agent, the hub routes it there; the answer comes
   back to the asking agent.
7. After the project has been quiet for a while (30 minutes by default), the
   **follow-up** updates the project summary and may propose memory entries (see
   [Memory and workspace](memory-and-workspace.md#follow-up-summaries)).

Messages that arrive while an agent works either **steer** the running turn (default) or
wait until it is done (**after**); this is set per agent and can be chosen per message.
Several messages sent in quick succession are bundled into one turn.

At most four sessions run in parallel per computer (`BUSTLEBOX_MAX_SESSIONS`); further
requests wait in a queue and are shown as such. A session stays open after its turn, so an
open but idle session still takes a slot. When a request would have to wait, the hub parks
the session that has been idle longest instead: it closes the CLI process but keeps the
session on record, and the next message to that agent in that project resumes the same
conversation. The queue therefore only holds requests back while all slots are busy
working (or starting, or waiting for an approval).

## Terms

| Term | Meaning |
|---|---|
| Agent | A named assistant with its own CLI, instructions, memory and workspace. |
| Project | A conversation about one piece of work. Called *topic* in the database (`topics` table) for historical reasons. |
| General | Every agent's default project for anything that does not need its own. |
| Session | One CLI session of one agent in one project; resumed across messages. |
| Hub | The computer that stores everything. |
| Host | A computer that runs agents. |
| Device | Anything paired with the hub: a computer acting as host, or a phone/browser. |
| Routine | A scheduled task of an agent in a project. |
| Access | A set of environment variables to run a CLI on something other than its own login. |
