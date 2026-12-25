# Agents

An agent is a named assistant that runs on one of the coding CLIs — Claude Code, Codex or
Gemini CLI — on one of your computers. Unlike a bare CLI session it is long-lived: it has
its own instructions, memory, workspace and a list of projects.

## Settings

| Setting | Meaning |
|---|---|
| Name, picture | How it appears in the app and how others address it (`@Name`). |
| AI tool (runtime) | `claude`, `codex` or `gemini`. Only tools installed on the chosen computer are offered. |
| Computer | The host it runs on. Changing it moves the agent; its workspace follows ([Computers](computers-and-devices.md)). |
| Model, thinking effort | Defaults for its projects; a project can override both. Empty = the CLI's default. The list is what the CLI reports. Each computer checks every 30 seconds (by file, without starting the CLI) whether a CLI was installed, updated or removed, and scans again once the file has settled. |
| Instructions | Your system prompt for this agent ("you are …, you always …"). The agent can extend it on request with the `system_prompt` tool. |
| Response style, language | Brief / normal / detailed; the language follows the app unless set. Whatever the style, every agent answers the question first, goes through questions passed on from others one by one (question, then recommendation), leaves out side findings that don't change the answer and only offers drafts for third parties. |
| Permissions | When it has to ask before using a tool (see below). |
| Follow-up messages | Whether a message sent while it works steers the running turn or waits until it is done. |
| Access | Its own CLI login (default) or an [access](access.md). |
| Voice | Voice and speaking speed in voice mode, per provider, with *Listen* for a sample. New agents get different voices ([Voice](voice.md#voices)). |

## Sessions

Each agent has one session per project it takes part in. The hub resumes that session for
every new message, so the agent keeps its working context. A fresh session starts when the
old one has not been used for 12 hours, or when the agent's AI tool or the project's folder
changed. A fresh session does not start from zero: it gets the context below.

The CLIs keep their own transcripts (`~/.claude`, `~/.codex`, `~/.gemini`); Bustlebox stores
the conversation itself in the hub and deletes the CLIs' transcripts when the project or
agent is deleted.

## What an agent knows when a session starts

The system prompt is built from:

1. **Base prompt** (`server/src/prompts.ts`): what Bustlebox is, how to work with other
   agents, how to use memory and the workspace, how to shape an answer, house rules.
2. **Workspace**: where its workspace is, this project's folder in it, and the user's
   folder for the project if there is one.
3. **Name, response style, language.**
4. **Your instructions** for this agent.

The first message of a fresh session additionally carries:

- the **project instructions**, repeated after changes and every 25 turns, because CLIs
  compact long sessions;
- the agent's **core memory** in full and the number of its other notes (it finds and reads
  those with `memory_list` and `memory_read` when a question needs them); later in the
  session only core entries that changed are sent again;
- the **summary** of this project. Other projects are not listed; the agent looks them up
  with `projects_search` or `projects_list` when the current one refers to them, so old
  topics do not pull its answers away from the question;
- a list of the **newest files** in this project's workspace folder and in `shared/`;
- the **agents it can address** with `@Name`.

Links to other projects in a message (`bustlebox://project/<id>`) are expanded with that
project's title, owner, summary and, for a message link, the linked message.

## Tools from the hub

Every session gets the hub's MCP server. Its tools are what make an agent a Bustlebox agent:

| Tool | Purpose |
|---|---|
| `memory_list`, `memory_read`, `memory_write` | The agent's memory ([Memory](memory-and-workspace.md)) |
| `projects_list`, `project_read`, `projects_search` | Look into its other projects, full-text search over past conversations |
| `create_project` | Create a new project of its own when you ask for it (title, optional instructions, folder and a first post, e.g. the current state when work moves there); returns the link; if an active project has the same title it creates nothing and asks you whether to use that project or another title |
| `rename_project` | Rename one of its own projects (the current one by default) when you ask for it; only the title changes, links, files, routines and history stay; General cannot be renamed, and a title an active project already has is refused |
| `project_instructions` | Change this project's instructions when asked |
| `system_prompt` | Change its own instructions when asked |
| `share_file` | Attach a file it made to its answer ([Files](data-and-backups.md#files-from-agents)) |
| `share_port` | Make a server it started (dev server, preview) reachable on your other devices ([Sharing a server](computers-and-devices.md#sharing-a-server-an-agent-started)) |
| `list_agents` | Who else is there |
| `react` | React to a message with an emoji |
| `list_routines`, `create_routine`, `update_routine`, `set_routine_enabled`, `delete_routine`, `run_routine` | [Routines](routines.md) |

## Permissions

| Mode | Behaviour |
|---|---|
| `ask` | Every tool that is not on the agent's allow list asks first. |
| `auto` (default) | The CLI decides and asks when unsure. |
| `bypass` | Never asks. |

A question appears as a card in the project (and as a push notification on the phone):
*Allow*, *Deny* or *Always allow*, which adds the tool to the agent's allow list. The
agent's workspace is always writable without asking.

**Folder trust.** A folder can make a CLI run code on its own: hooks, MCP servers, project
settings (`.claude/settings.json`, `.mcp.json`, `.codex/config.toml`,
`.gemini/settings.json`). The first time an agent works in such a folder on a computer,
Bustlebox asks whether to trust it. An untrusted folder is opened without those settings;
its rule files (`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`) are still passed to the agent as text.

## Agents working together

Write `@Builder …` in a project — you or an agent — and Builder joins as a **guest** and
answers there, in its own session on its own computer. The hub routes the messages.

- Without a mention, the project's owner answers.
- An agent asks another one by starting its reply with `@Name` and a self-contained
  request. Its turn ends; the answer comes back when the other agent addresses it.
- Mentioning several agents at once starts a **round**: they answer one after another and
  then react to each other once; the asking agent gets all contributions together.
- Agent-to-agent messages fold into one exchange line in the chat. An approval waiting
  inside an exchange is shown in the main chat above that line.
- A guest on another computer works in its own workspace, not in the project's folder (that
  path exists only on the owner's computer). It keeps its notes for the project in
  `projects/guest-<project>/` of its own workspace.
- For independent work, give the other agent the job directly in one of its own projects.

## Recurring work

An agent's past projects — including those it joined as a guest — are its record of how
things were done. When a task sounds familiar ("like last time"), the base prompt tells it
to search with `projects_search`, read the newest fitting project and repeat the approach,
including the corrections you made then.
