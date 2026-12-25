# Projects

A project is a conversation with one agent about one piece of work — not necessarily code:
a feature, a research question, a client, a recurring report. It is the unit you come back
to: history, summary, instructions, folder and routines all belong to a project.

In the database projects are stored in the `topics` table (an older name).

## Kinds

- **General**: every agent has one. It is the default place for anything that does not need
  its own project. It cannot be archived or deleted.
- **Project**: created by you, with a title and optionally a folder.

## Folder

A project can point to a folder on the owner agent's computer — usually a repository or a
client folder. The agent's session starts there and the CLI picks up the folder's own rules
(`CLAUDE.md`, `AGENTS.md`, `GEMINI.md`). The folder belongs to you: the agent works in it when
the task is about it, but keeps its own notes in its [workspace](memory-and-workspace.md).

**When to add one:** when the work happens in files you own — code above all, but also a
client folder or a manuscript — or when several projects work on the same material. **When
not to:** research, writing, planning and reports, where the result is the conversation and
the documents the agent attaches. The [user guide](guide.md#folders-optional-but-powerful)
explains this in more detail.

Without a folder, the session starts in the project's folder inside the agent's workspace.
Changing the folder starts a fresh session. Folders that contain hooks, MCP servers or CLI
settings ask for [trust](agents.md#permissions) first.

## Instructions

Project instructions are standing rules for one project ("answer in English here", "the
spec is in docs/spec.md"). Edit them in the project settings or ask the agent to add
something; it uses the `project_instructions` tool and adds rather than rewrites. They are
sent at the start of each session, again after every change and every 25 turns.

## Drafts

Every project has its own message field. Unsent text, project-link chips and attachments
are stored per project (in the device's local storage), so switching projects never
carries a draft over, and a restart keeps it. Sending, or emptying the field, removes the
draft.

## Model and effort

A project can override its agent's model and thinking effort, for example a cheaper model
for a simple recurring project.

## Summary

The [follow-up](memory-and-workspace.md#follow-up-summaries) keeps a short summary of every
project (goal, decisions, status, open points, links). It feeds fresh sessions, project lookups
(`projects_list`, `projects_search`) and links from other projects.

## Links, search and branching

- **Links:** every project and message has a link `bustlebox://project/<id>` (with
  `?message=<id>` for one message). Paste it into any project; the agent gets the linked
  project's summary and the linked message. *Copy link* puts it on the clipboard as Markdown
  `[title](link)` (plain text) and as an HTML anchor (rich text), so it stays clickable when
  pasted elsewhere; the composer turns either form back into a link chip.
- **Search:** full-text search over all messages (SQLite FTS5, accents ignored), in the app
  and for agents via `projects_search`.
- **As new project:** branch a message off into a project of its own. Both projects show a
  link to each other.
- **Quote** a message to answer it specifically; **react** with emoji (agents are told and
  can react too).

## Guests

Mentioning another agent with `@Name` brings it into the project as a guest (see
[Agents working together](agents.md#agents-working-together)). The project stays owned by
its agent.

## Organising

Sort projects by drag and drop, choose a chat view (timeline or bubbles) and
archive projects you are done with. Archived projects stay searchable and readable by
agents. Deleting a project removes everything that belongs to it (see
[Deleting](memory-and-workspace.md#deleting)).
