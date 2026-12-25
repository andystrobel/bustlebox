<p align="center">
  <img src="docs/images/icon.png" width="128" height="128" alt="Bustlebox app icon">
</p>

<h1 align="center">Bustlebox</h1>

**A home for your own AI agents.** Bustlebox is a desktop app (with a phone web app) where
you work with long-lived agents built on the coding CLIs you already use — Claude Code,
Codex and Gemini CLI — running on your own computers, with your own logins.

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/app-dark.png">
  <img src="docs/images/app-light.png" alt="Bustlebox on the desktop: agents and their projects in the sidebar, a project conversation in which the agent Atlas brings in the agent Juno">
</picture>

## Why Bustlebox exists

Claude Code, Codex and Gemini CLI are excellent agents, and by now they come with desktop
apps, not just a terminal. But every one of those apps is locked to a single provider. You
can't put Claude, GPT and Gemini on the same project, let each do what it is best at, and
have them check each other's work. On top of that, a session is tied to one machine, and
using several agents for real, ongoing work still means juggling windows, copying context
between them and re-explaining the same things again and again.

Bustlebox turns those agents into one team you can actually live with:

- **All providers, one team.** Claude Code, Codex and Gemini CLI agents work side by side
  in the same project. Let one write the code, another review it and a third do the
  research, so you get the strengths of every model instead of betting on one.
- **Agents with a name and a memory.** Each agent has its own instructions, its own memory
  and its own workspace on disk. It remembers what you told it last week and what it worked
  out in another project.
- **Projects instead of throwaway sessions.** Every piece of work is a project: a
  conversation with history, a summary, optional instructions and an optional folder. You
  can leave it for days and pick it up where you left off.
- **Agents that work together.** Mention `@Name` in a project and another agent joins,
  even if it runs on a different computer.
- **Your machines, your data, your subscriptions.** Everything is stored on a computer you
  own. Agents run through the CLIs' own logins (or credentials you provide); there is no
  Bustlebox cloud in between.
- **Everywhere you are.** Link a Mac mini, a MacBook and your phone over Tailscale; any of
  them can talk to every agent.
- **Recurring work on autopilot.** Routines let an agent run a task on a schedule and
  report back in a project.

## Features at a glance

**Agents and projects**
- Agents with a name, a picture, instructions, a model and thinking effort, on Claude Code,
  Codex or Gemini CLI, each on the computer of your choice.
- Every agent has its projects: a *General* project plus one project per piece of work,
  each with history, a running summary and optional project instructions.
- Projects with or without a folder: point a project at a repository and the agent works
  right in it, following its `CLAUDE.md` / `AGENTS.md`; leave the folder out for research,
  writing and planning.

**Agents working together**
- `@Name` brings any agent into a project as a guest, on its own computer.
- Agents ask each other for help; their conversation folds into one line you can open.
- Rounds: ask several agents at once and let them answer one after another.

**Knowledge that stays**
- Memory per agent (core facts always present, notes on demand), editable by you.
- A workspace per agent for notes, drafts and research; file paths in an answer are links
  that open the current version of the document in a reading panel.
- Full-text search across all projects, for you (`⌘K`) and for the agents.
- Links to projects and messages that agents understand; branch a message into a new project.

**Control**
- Approvals per agent (ask, automatic, allow everything) with *Always allow*; trust prompts for
  folders that can run code.
- Steer an agent while it works, or stop it.
- Routines: scheduled tasks that report back in a project.
- Set things up by asking: an agent creates projects, routines, instructions and memory
  notes from the chat when you tell it to.
- Voice calls: talk to an agent like on the phone, with a fast speech model as its voice
  (OpenAI, xAI or Google Gemini, your own key) and the agent doing the work in the background.
  Each agent has its own voice and can use its own provider; a call shows up in the chat as one row with its transcript and summary,
  and the agent remembers it afterwards in the text chat.
- Dictation: the microphone button in the input field turns speech into text you check and
  send, through OpenAI (agent names and terms spelled right) or free with the device's own
  recognition.
- Vocabulary: names and terms (nicknames, products, abbreviations) as tags in the language
  settings, so calls and dictation understand and spell them right with every provider.

**Everywhere, on your own machines**
- Hub on one Mac, agents on several, the phone as a web app with push notifications, all
  over Tailscale.
- Dev servers an agent starts can be opened on your other devices.
- Nightly backups, automatic updates, German and English, light and dark.

New here? The [user guide](docs/guide.md) explains how it all fits together.

Bustlebox is chat-first and opinionated about knowledge: short facts go into memory,
longer documents into the agent's workspace, code knowledge into your repository.

## Quick start

1. Install at least one CLI and log in: [Claude Code](https://claude.com/claude-code),
   [Codex](https://github.com/openai/codex) or [Gemini CLI](https://github.com/google-gemini/gemini-cli).
2. [Download the latest DMG](https://github.com/andystrobel/bustlebox/releases/latest)
   (macOS, Apple silicon), open it and drag Bustlebox into *Applications*. The app is signed
   and notarized by Apple and updates itself. On first start it installs its background
   service (the *hub*) as a LaunchAgent; nothing else to configure. Prefer building it
   yourself? See [Development](docs/development.md).
3. Create an agent: pick a name, the CLI it runs on and, optionally, instructions.
4. Talk to it in its *General* project, or create a project for a specific piece of work
   and give it a folder (for example a repository).

Want to use it from another computer or your phone? See
[Computers and devices](docs/computers-and-devices.md).

## Documentation

| Document | What it covers |
|---|---|
| [User guide](docs/guide.md) | How Bustlebox is meant to be used: agents, projects, folders, working with several agents, files, approvals, routines, devices, settings |
| [How it works](docs/how-it-works.md) | Architecture: app, hub, hosts, runtimes; what happens when you send a message |
| [Agents](docs/agents.md) | What an agent is, sessions, the context it gets, permissions, its tools, agents working together |
| [Memory and workspace](docs/memory-and-workspace.md) | How agents remember things: core memory, notes, project summaries, the workspace on disk |
| [Projects](docs/projects.md) | Projects, folders, instructions, summaries, links, branching, archiving, deleting |
| [Routines](docs/routines.md) | Scheduled tasks, reporting, missed runs, who may switch them on |
| [Computers and devices](docs/computers-and-devices.md) | Hub and hosts, pairing, the phone, network and security |
| [Access](docs/access.md) | Running an agent on an API key or Bedrock instead of the CLI login |
| [Data, files and backups](docs/data-and-backups.md) | Where everything is stored, shared files, nightly backups, what deleting removes |
| [Development](docs/development.md) | Repository layout, running, testing, building, releasing |
| [Versions](docs/versions.md) · [Third-party notices](docs/THIRD_PARTY.md) | Pinned dependencies and licenses |

**The docs are part of the product.** A change that alters behaviour described here updates
the matching document in the same commit.

## Status

Bustlebox is young and moves fast. It runs on macOS (Apple silicon); the phone app is a web
app served by the hub. Expect rough edges and breaking changes between versions.

## License

[MIT](LICENSE)
