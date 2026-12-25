# Data, files and backups

Everything lives on the hub, in its data folder, except the agents' workspaces and the
CLIs' own transcripts, which live on the computer each agent runs on.

## The data folder

`~/Library/Application Support/Bustlebox/` (override with `BUSTLEBOX_DATA_DIR`):

| Path | Content |
|---|---|
| `bustlebox.db` | SQLite database: agents, projects (`topics`), messages (with full-text index), memory, summaries, routines and their runs, computers, devices, accesses, settings |
| `files/` | Attachments and shared files, content-addressed by SHA-256, stored once |
| `workspaces/<agent id>/` | Workspaces of the agents that run on this computer ([Memory and workspace](memory-and-workspace.md#workspace)) |
| `backups/` | Nightly backups (default location, can be changed in Settings) |
| `token` | Bearer token for local clients (mode 0600) |
| `runtime/` | `node` and `server.mjs`, installed by the desktop app |

Secrets (accesses, device tokens) are never in this folder; they are in the macOS Keychain.

## Files from agents

An agent shares a file it made with the hub tool `share_file(path)`: its computer sends the
file to the hub (at most 50 MB, only from its working folders or the temp folder, resolved
without following symlinks out of them), and it is attached to the agent's answer. In the
app, Markdown and text documents open in a reading panel next to the chat (full screen on
the phone); everything else opens in the browser or downloads, on every device.

A shared file is a copy at that moment. Within one answer, sharing a file with the same
name again replaces the earlier version. The base prompt tells agents to use `share_file`
for images, PDFs, HTML and the like, and when you ask for a copy.

Text documents an agent writes for you (drafts, plans, research) are not copied. The agent
names their path in backticks, and the app turns it into a link: `GET
/api/projects/<id>/agent-file?agent=<id>&path=<path>` reads the file from the agent's
computer at that moment, under the same rules as `share_file` (its working folder, its
workspace, the project's folder or the temp folder, no symlinks out of them, at most 10 MB;
only agents that work in the project). Relative paths starting with `projects/` or
`shared/` are resolved in the workspace, others in the working folder first. Agents often
name a file by its name only (`sources-index.md` for `projects/x/drafts/sources-index.md`):
when the path does not exist, the agent's computer looks for a file ending in it, first in the
working folder, then in the whole workspace, and takes the most recently changed one. Markdown and
text open in the reading panel, other types in the browser. Nothing is stored on the hub,
so the link always shows the current version and needs the agent's computer to be online.

Agents that receive a message with files (for example as a guest on another computer) get
them in their computer's inbox with a local path; the same goes for files you attach. HTML,
SVG and other active types are served with a sandboxing Content-Security-Policy.

## Backups

Every night at 3:00 the hub writes a backup:

```
<backup folder>/
├── files/<sha>.<ext>                     shared by all days (hard links where possible)
└── YYYY-MM-DD/
    ├── bustlebox.db                      consistent copy (VACUUM INTO)
    └── workspaces/<agent id>.tar.gz      every workspace on a computer that is online
```

Backups are kept for 14 days. Settings shows the last backup and any error.

**Restore:** stop the service, copy a day's `bustlebox.db` and the files back into the data
folder, start the service. Workspaces are restored by unpacking their archive into
`workspaces/<agent id>/` on the agent's computer.

## Deleting

What deleting a project or an agent removes is described in
[Memory and workspace](memory-and-workspace.md#deleting). Backups are not edited; deleted
data rotates out of them after 14 days.
