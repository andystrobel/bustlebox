# Memory and workspace

Bustlebox gives every agent three places to keep knowledge, each for a different size and
lifetime of information. The rule of thumb the agents follow:

| What | Where | Example |
|---|---|---|
| A short fact or preference (one or two lines) | **Memory** | "Sam prefers German replies with correct umlauts." |
| Anything that reads like a document | **Workspace** (files) | Research, plans, handovers, drafts |
| Knowledge about a codebase | **The repository** (`AGENTS.md`, docs) | How to build, test and structure the code |
| What happened in one project | **Project history and summary** | Decisions and open points of a conversation |

## Memory

Each agent has its own memory, stored on the hub (`memory_notes` table) and shared across
all its projects. You see and edit it in the agent's **Memory** tab; agents use the tools
`memory_write`, `memory_read` and `memory_list`.

An entry has a title, content (up to 4,000 characters), a kind and a source link to the
project it came from.

- **Core** entries are loaded in full into every new session; later in the session only
  the core entries that changed are sent again. Keep them few and short: facts that matter in most projects.
- **Notes** (the default) are not shown to the agent; it finds one with `memory_list` when it seems
  relevant. Project-specific notes start with the project name
  ("Checkout redesign: handover file"), so they stay findable from other projects.

When you say "remember …", the agent saves it right away and reacts with ✅ instead of writing
that it did. On its own it saves only what lasts: your decisions, corrections of how it works and
facts that will matter again, not intermediate states of a discussion. Saving is silent; the
collapsed tool calls under its message show what it saved. Writing an entry with an existing title
replaces it.

Bustlebox memory is the one you see and manage; agents are told to prefer it over any
memory feature of their CLI.

## Follow-up summaries

After a project has been quiet for a while (30 minutes by default), a small model runs the **follow-up** on the hub, using the same AI tool and login as the project's agent. It:

1. updates the project's **summary** (about 350 words, in the conversation's language:
   goal, decisions, status, open points, links), keeping what still holds and dropping what
   was superseded;
2. may propose up to five **memory entries** worth keeping beyond the project. New titles
   are saved directly. An entry that would change an existing one becomes a **proposal**
   that you accept or discard in the Memory tab.

The summary is what a fresh session of this project starts with, and what other projects
see when they look this one up or link to it. It is refreshed first
whenever it is needed and behind the conversation.

## Workspace

Every agent has a folder of its own on the computer it runs on: its knowledge base across
all its projects, like a notebook on disk. You do not see it in the app; the agent reads and
writes it freely (no approval needed).

```
<data folder>/workspaces/<agent id>/
├── AGENTS.md                 conventions, written once
├── shared/                   knowledge for several projects
│   └── research/ …
└── projects/
    ├── general/              the General project
    └── <project>/            everything for one project
        ├── research/
        ├── plans/
        └── drafts/
```

- Files go into the subfolders `research/`, `plans/` or `drafts/`, with lowercase-hyphenated
  names and a short header (title, date, sources).
- The agent looks into its workspace before researching or asking you, and writes down
  without being asked the results that later work builds on: research results, your
  decisions, plans and handovers, not the course of a discussion or open options. A quick question with a one-off answer leaves no file
  behind, so the workspace stays a knowledge base rather than a pile of notes.
- When you attach a document as a handover or as knowledge for the work, the agent saves it
  (or a faithful summary) into its workspace.
- Documents stay current: when you change a decision that a workspace document records
  ("the timeout is 120 seconds now"), the agent updates that document in the same answer,
  changes only the affected passage, without mentioning it in the answer. Documents the change does not
  touch stay as they are.
- The agent names a document's path only when you ask for it or where something is written
  down, or when the document is what you asked for. It writes the path in backticks (`projects/<project>/research/x.md`). The app makes it a link that opens the
  file as it is now ([Files from agents](data-and-backups.md#files-from-agents)). Images,
  PDFs and HTML it attaches with `share_file`.
- A project without a folder of yours starts its session in `projects/<project>/`. A project
  with a folder starts there, but the agent never puts its own notes into your folder.
- A guest keeps its notes for someone else's project under `projects/guest-<project>/`.

The workspace lives on the agent's computer, not on the hub. When the agent moves to another
computer, the workspace is copied over and then removed from the old one (as soon as both are
online). The nightly backup includes every reachable workspace.

## Deleting

Deleting a project removes its conversation (including exchanges between agents and voice
calls), its search index, its summary, its folder in every participating agent's workspace,
attachments nobody else uses and the CLIs' transcripts of its sessions, and its routines
(the delete dialog names them). Memory notes stay, because what an agent learned is its own:
a note's source link to the project is cleared and links to it in the text are removed (a
markdown link keeps its text). Deleting an agent removes its memory, its whole workspace and
all its projects. If a computer is offline, its part of the cleanup runs once it is back.

Your own project folder stays, unless the user ticks *Also delete the project folder* in the
delete dialog (off by default). Then the folder is deleted first, on the agent's computer
(`project_folder_delete`, macOS: moved to the Trash), and only if that worked the project
goes too. Refused, and nothing deleted: the computer is offline, another project uses the same
folder or one inside or around it, or the folder is clearly not a project folder (a symlink,
the root or a drive, the home folder or a folder directly in it, Bustlebox's data folder).

At every start the hub also cleans what older versions left behind: search-index rows of
deleted messages, links to deleted projects in memory notes, and attachments nothing uses
that are older than a week (uploaded but never sent, replaced avatars; the week keeps drafts
safe). Tests: `test/unit-project-delete.ts`, `test/run-e2e.sh workspace`.
