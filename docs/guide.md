# User guide

How Bustlebox is meant to be used: the ideas behind agents and projects, what each feature
is for and when to reach for it. The other documents go into the technical details; this
one explains the app from the user's side.

## The idea in one paragraph

You build a small team of **agents**. Each agent is a named assistant with its own
instructions, memory and workspace, running on Claude Code, Codex or Gemini CLI on one of
your computers. Every piece of work you give an agent is a **project**: a conversation
that keeps its history and a summary, so you can leave it and come back days later. Agents
can bring each other into a project and talk to each other, and everything stays on your
own machines.

```
You
 ├── Agent "Atlas" (Codex, MacBook)
 │     ├── General
 │     ├── Pricing page update   ← folder: ~/code/website
 │     └── Flaky CI tests        ← folder: ~/code/website
 ├── Agent "Nova" (Claude Code, Mac mini)
 │     ├── General
 │     ├── Competitor research   ← no folder
 │     └── Weekly digest         ← routine every Monday
 └── Agent "Juno" (Gemini CLI, Mac mini)
       └── General
```

## Agents

An agent is a role, not a chat window. Give it a name and instructions that describe who
it is and how it works ("You are our front-end developer. You write tests for every change
and keep answers short."). Create one agent per role or area you want to delegate:
development, research, writing, a client, your personal admin.

**Settings that matter most** (agent → *Settings*):

- **AI tool and computer:** which CLI it runs on and on which of your computers. An agent
  on the MacBook can work in the MacBook's folders; one on the Mac mini keeps working when
  the laptop is closed.
- **Model and thinking effort:** defaults for all its projects; a project can override them.
  The model list comes from the CLI itself. When you install or update a CLI, Bustlebox
  notices within about a minute and offers the new models, no restart needed. *Settings →
  Installed AI tools → Scan again* does the same right away.
- **Instructions:** its standing rules. The agent can extend them itself when you ask it to
  ("remember for good that you always answer in English").
- **Response style and language:** brief, normal or detailed; the language follows the app
  unless you set one. The style sets the length; the shape is the same for all agents: the
  answer to your question comes first, questions from someone else (say, a ticket comment) are
  answered one by one with the question in front, and side findings or a draft reply for a
  third person are offered rather than piled on. If an answer still feels too long, try
  *brief* or a lower thinking effort: high effort means more research, and more to report.
- **Permissions:** whether it asks before using tools (see [Approvals](#approvals)).
- **Messages while working:** what happens when you write while it is still working:
  *Steer in* (your message reaches the running answer, useful for corrections) or
  *Afterwards* (it is answered once the current answer is done).
- **Access:** its own CLI login (default) or an API key / Bedrock ([Access](access.md)).

The agent's **workspace** is its own folder on its computer, where it keeps notes,
drafts and research. These documents live on: when you change a decision later, the agent
updates the document that records it, so a handover never goes stale. *Show workspace in Finder* at the bottom of the agent settings shows it;
on another computer the button says where the workspace is instead. Details:
[Agents](agents.md), [Memory and workspace](memory-and-workspace.md).

## Projects

Projects always belong to one agent and appear under it in the sidebar.

- **General** exists for every agent. Use it for quick questions and anything that does not
  deserve its own project. It cannot be deleted.
- **Create a project** (the `+` next to the agent) for every piece of work you will come
  back to: a feature, a research question, a client, a recurring report. One project per
  topic keeps the history focused, the summary meaningful and the agent's context clean.
- **Or let the agent set it up.** Mid-conversation you can say *"Good point, make a new
  project for this, add a routine that checks it every Monday at 8, and remember that I
  want prices in EUR per gram."* The agent creates the project (with instructions or a folder if
  you name them), puts the routine into it, saves the note to its memory and answers with
  a link to the new project. It only does this when you ask for it directly. If a project
  with the same name already exists, it creates nothing and asks you first: work in the
  existing project, or pick another name?
- **Moving work to a fresh project.** When a conversation has drifted (say, a day spent on
  a migration instead of the actual topic), ask the agent: *"Rename this project to
  'Migration', then create a new project 'Contracts' and post the current state and open
  points there."* It renames the project, creates the new one and writes a first post in
  it, so the new project starts with a clear status. The agent can rename only its own
  projects, never General, and only when you ask for it. Renaming changes just the title:
  links, files, routines and history stay where they are.

Every project keeps a **summary** (goal, decisions, status, open points) that Bustlebox
updates in the background. When you return after a week, or when the agent's session is
fresh, the agent starts from that summary instead of from zero.

### Folders: optional, but powerful

A project can be linked to a folder on the agent's computer, usually a code repository or
a client folder. You choose it when creating the project or later in the project header
(*No folder* → *Choose folder*).

**Add a folder when the work happens in files you own:**

- **Code.** The agent starts in the repository, can read, change and test the code, and
  automatically follows the rules in the repository (`CLAUDE.md`, `AGENTS.md`,
  `GEMINI.md`). This is the main use.
- **Documents you keep anyway.** A client folder, a book manuscript, a folder of invoices:
  the agent reads and edits them where they live, and the results stay with your files.
- **Several projects on the same material.** "Pricing page update" and "Flaky CI tests" can
  both point to the same repository.

**Leave it empty when the result is the conversation itself:** research, writing, planning,
advice, a weekly digest. The agent then works in its own workspace (in a folder for this
project) and links the documents it writes in its answers, so you never have to look for files.

Good to know:

- The folder belongs to you. The agent works in it when the task is about it, but keeps
  its own notes in its workspace, not in your repository.
- The folder must exist on the agent's computer. Guests from other computers work in their
  own workspace instead.
- A folder that can run code on its own (hooks, MCP servers, CLI settings) asks for
  **trust** the first time; until then the agent opens it without those settings.
- Changing the folder starts a fresh session for the agent.

### Project instructions

Standing rules for one project ("the spec is in `docs/spec.md`", "write for beginners").
Open them from the project header or ask the agent to add something. They are sent again
after every change and regularly in long conversations, so they are not forgotten.

**Where does a rule belong?**

| Rule applies … | Put it in |
|---|---|
| to everything an agent does | the agent's **instructions** |
| to one project | the **project instructions** |
| to how a repository works | the repository's `CLAUDE.md` / `AGENTS.md` (the folder) |
| as a fact the agent should simply know ("Sam prefers short answers") | the agent's **memory**, just tell it |

### Keeping projects tidy

- **Drag and drop** projects to sort them; new ones go to the bottom.
- **Archive** projects you are done with. They stay readable and searchable, for you and for
  the agents.
- **Delete** removes the project, its messages, voice calls, files, routines and the agents'
  notes for it. The dialog lists the routines that would go with it; move a routine to another
  project first to keep it. What an agent learned in its memory stays; links to the deleted
  project are taken out of it. Your linked folder stays as it is, unless you tick *Also delete
  the project folder*: useful when the folder was only made for this project (a draft, a
  one-off website) and nothing else lives in it. It goes with everything in it, so check it
  first; on a Mac it lands in the Trash. Bustlebox refuses to do this for folders that are
  clearly not project folders (your home or Documents folder, a whole drive) and for a folder
  another project uses too; then nothing is deleted.
- **Chat view:** timeline (default) or speech bubbles, per project.

## Working with several agents

This is where Bustlebox differs most from a plain CLI.

- **Bring an agent into a project:** write `@Juno …` in any project. Juno joins as a
  **guest**, answers there in its own session and on its own computer, and the project
  stays with its owner. Without a mention, the owner answers.
- **Agents ask each other:** an agent can start its reply with `@Name` and a request. The
  other agent answers, and the result comes back to the project. These agent-to-agent
  messages fold into one line (*Atlas ⇄ Juno · 2 messages*); click it to read the
  conversation.
- **Rounds:** mention several agents at once (`@Atlas @Juno what do you think?`) and they
  answer one after another, then react to each other once.
- **Delegating independent work:** for a larger task, give it to the other agent in one of
  its own projects instead of a guest appearance.

**Status of an agent** (sidebar): while the agent works anywhere, also as a guest in
another agent's project or in a conversation with another agent, a small speech bubble with
three hopping dots sits at its avatar, like in the chat, so a busy agent stands out at a
glance. The bubble grows out of the status dot when the agent starts and shrinks back into
it when the agent is done (the dots stand still and the bubble simply appears with "Reduce motion" turned on in the system settings).
Otherwise a small dot shows the state: green = ready, blue = waiting for your approval,
grey = queued or offline, red = error. Each project's own dot
shows what happens in that project. An agent can work in several projects at the same
time, so writing to a busy agent in another of its projects is fine; it answers there in
parallel (up to four at a time per computer, then it waits its turn). Agents that are just
sitting idle don't count against that: the longest-idle one makes room and picks up its
conversation where it left off the next time you write to it.

Agents see who else is there and when to involve them follows from their instructions, so
"ask Juno for the copy" in Atlas' instructions is enough to make it a habit.

## Messages, files and documents

- **Unsent drafts stay with their project.** Each project keeps its own message field:
  start typing in one project, switch to another that just finished, answer there, and
  your half-written text (with attachments and quote) is waiting when you come back. Text
  never travels along to the project you switch to, so nothing is sent to the wrong place.
  Drafts are kept per device and survive restarting the app.
- **Attach files** with the paperclip or by dragging them onto the message field (up to
  25 MB each, videos up to 100 MB). The agent gets them on its own computer. Agents cannot
  watch a video directly: they open the file there and pull out still frames (for example
  with ffmpeg), so a screen recording works well to show a bug that only flashes up briefly.
  If that computer has no such tool, the agent says so. On Android the paperclip asks
  whether to *take a photo* or *choose an image*: the system photo picker offers no camera
  of its own. To remove an attachment before sending, use the small × on its corner: on a
  computer it appears when you point at the attachment, on a phone or tablet it is always
  shown.
- **Documents from agents** (drafts, plans, research): when an agent names a file in its
  answer, such as `projects/website/research/competitors.md`, the path is a link. Click
  it and the file opens in a reading panel next to the chat (full screen on the phone), with
  *Open in browser* and *Download*. The panel reads the file from the agent's computer on
  every click, so you always see the current version, even after the agent changed it ten
  times; nothing piles up as attachments. That needs the agent's computer to be online.
  Images, PDFs and other files the agent attaches with `share_file`: those are a copy of
  that moment and stay readable even when its computer is off.
- **Steer while it works:** write while the agent is busy to correct course (see
  *Messages while working* above). *Stop* (`Esc`) ends the running answer.
- **Quote** a message to answer it specifically, **react** with an emoji (agents react
  too), **mark as unread** to come back to something later.
- **Delete a message** (menu *…* on the message, long press on the phone): your own
  messages and finished agent answers, with their attachments. It only leaves the history:
  the agent still knows it in that conversation, and what it did (files, routines,
  memory) stays. An answer that is still being written cannot be deleted; stop it first.
- **Tool calls:** by default you see which tools an agent uses (files, commands, MCP).
  Switch them off under *Settings → General → Show tool calls* to see only the answers.
  Steps where an agent only used tools and wrote nothing yet are then hidden completely
  (for example when you send a message while it is working); switch tool calls on to see them.

## Links, search and branching

- **Links:** every project and every message has a link (*Copy link*: in the message's
  hover toolbar, on the phone with a long press, for a project in its ⋯ menu). Paste it into
  any project and the agent gets the linked project's summary and the message. Clicking a
  link opens the project and jumps to the message.
- **Links in other apps:** *Copy link* copies a ready-made link with a title (project name and
  the start of the message), not just the bare address. Notes and Markdown editors get
  `[Title](bustlebox://…)`, apps with formatting (mail, docs) get a clickable link. That
  matters because `bustlebox://` is not a web address: pasted on its own, most apps would show
  it as plain text. Clicking it on a computer with Bustlebox opens the app at that spot.
- **Search** (`⌘K`) searches all messages of all projects. Agents can search past projects
  as well, which is how they repeat something "like last time".
- **As new project:** turn a message into a project of its own when a side topic grows too
  big. Both projects link to each other.

## Approvals

What an agent may do without asking is set per agent:

| Mode | Behaviour |
|---|---|
| *Ask* | Every tool that is not on its allow list asks first. |
| *Automatic (like the terminal)* (default) | The AI tool decides and asks when unsure. |
| *Allow everything* | Never asks. |

A question appears as a card in the project and as a notification on the phone: *Allow*,
*Deny* or *Always allow* (adds the tool to the agent's allow list).

## Memory

Agents remember on their own: facts about you and your work go into their **memory**
(*Memory* tab), longer documents into their workspace, and every project keeps its summary.
Tell an agent "remember that …" to store something, or edit the entries yourself. *Core*
entries are known in every conversation, *notes* are read when needed.
[Memory and workspace](memory-and-workspace.md) explains the details.

## Routines

A routine is a recurring task: "every weekday at 8: summarise new issues", "every Monday:
weekly digest". It belongs to a project, works there and reports there; you choose whether
it reports every run, only on errors or questions, or never. Create one in the agent's
*Routines* tab, from the project menu, or by asking the agent. [Routines](routines.md)

## Computers and devices

Bustlebox runs on one Mac out of the box. Add more when you need them:

- **Another Mac** can run agents (for example the MacBook for local repositories, the Mac
  mini for agents that work around the clock) or simply be a second window on everything.
- **Your phone** gets the app as a web app with push notifications for approvals, routine
  reports and unread replies (each can be switched off under *Settings → Notifications*).
- **Dev servers** an agent starts can be opened on your other devices; the agent shares the
  port and sends you the link.

All of it runs over your own Tailscale network. [Computers and devices](computers-and-devices.md)

## Settings, updates and backups

- **Settings → General:** language, appearance (light, dark, system), tool calls, and
  *About Bustlebox* with the version of this app and of the hub.
- **Updates** download in the background. When one is installed, Bustlebox offers a
  restart; it waits until no agent is working. *Check for updates* looks right away.
  After an update, a short notice says which version is now running.
- **Settings → Profile:** your name (what agents call you) and your picture.
- **Settings → Voice:** voice mode (talking to an agent like on a phone call, see
  [Voice](voice.md)). It is on by default but needs an API key from a speech provider
  (OpenAI, xAI or Google Gemini), which that provider bills by usage, separately from your
  subscriptions. Bustlebox checks the key before saving it and keeps it in the hub's
  Keychain only. Without a key the call button shows a warning; turning voice mode off hides
  the button.
- **Calling an agent:** the phone button next to *Send* starts a voice call with the agent of
  the project, on the computer and on the phone. On the computer the call is a small card
  that floats over the app, so you can watch the chat while the agent works: drag it to any
  corner (it remembers the spot) or show it large. On the phone the call fills the screen and
  shrinks to a pill at the top. While you talk, the agent's avatar in the sidebar has a red
  badge with sound waves, also when you are in another project. Talk as on the phone: you can interrupt it
  at any time (speakers work, no headset needed: the app keeps the agent's own voice from
  being taken for yours), mute yourself, turn the sound off or show live captions. Useful when your
  hands are busy or a question is quicker said than typed. On the phone the call ends when
  the screen locks or you switch apps, because the browser cannot use the microphone in the
  background. Everything said is saved with the call.
- **Work during a call:** the voice hands what you ask for to the agent itself, which works
  in the project as in the chat (same session, same tools). Meanwhile you can keep talking:
  ask how far it is, add something ("and check the tests too"), or say stop. The voice tells
  you when the agent is done, when it ran into a problem, and reads out its questions; your
  spoken answer goes back to the agent. If the agent needs your permission for an action,
  the voice asks you, and "yes" or "no" is enough. The tasks appear in the chat as your
  messages, so you can read the details later. A question gets a short spoken answer, not
  a written report. What the agent makes during a call (a file, a draft, a list) appears in the chat right away, marked "From the voice call", so you can read
  it while you talk instead of having it read out. If the agent's computer is switched off or
  not connected, the voice says so; the task waits and starts once the computer is back.
  Should the voice stay silent after a result, the app reminds it after a few seconds to
  tell you. The voice never claims a task is done before the agent's result is there. The
  speech recognition knows the agents' names and the project title, so names come out right,
  and it waits a moment before taking a pause as the end of your sentence. If a call behaves oddly, the hub keeps a timeline of it (times and event types
  only, nothing that was said) in `logs/voice-calls.log` in its data folder.
- **Choosing a provider:** Settings → Language offers four: OpenAI Realtime, OpenAI GPT-Live
  (28 voices in 9 languages, each made for its language, uses the OpenAI key), xAI
  (sounds like Grok) and Google Gemini Live. The one chosen there is the
  default for all agents. In an agent's settings, *Provider* lets that agent speak through
  another one, e.g. a chatty assistant on Gemini and a careful reviewer on OpenAI;
  only providers with a stored key are offered. If that key is removed later, the agent
  simply calls through the default. Each agent keeps its own voice per provider; the agent
  settings show GPT-Live voices with their language.
- **Which key does what:** one key can serve several features (the OpenAI key serves calls
  and dictation). Every key card in Settings → Language shows what it is used for right now,
  and removing a key that is in use asks first and says what changes.
- **Dictation:** the microphone button next to the phone turns what you say into text in the
  input field, after what you already typed; you check it and send it yourself. Press it,
  speak, press it again. In Settings → Language you pick the recognition: *OpenAI*
  (recommended: agent names and terms come out right, needs the OpenAI key) or
  *System recognition* (your device's own, no key, but weaker
  with names). Without an OpenAI key dictation uses the system recognition until you add one.
  If the microphone is not allowed, a hint says where to allow it.
- **Vocabulary:** Settings → Language → *Vocabulary* holds names and terms calls and dictation
  should understand and spell right (a nickname, a product, an abbreviation). Type a word and
  press Enter, it becomes a tag; the × removes it. Useful whenever the speech recognition keeps
  turning a name into a similar ordinary word. Agent names and the project title are known
  without it. Works best with OpenAI Realtime, xAI and dictation through OpenAI; with GPT-Live
  and Gemini the voice understands the words, but the transcript may still show another word.
- **After a call:** the chat shows the call as one row ("Voice call · 12 min · 3 tasks"),
  with a green dot while it runs. Clicking it opens the side panel with everything said and the
  agent's results with their tool calls. Written results are labelled "Result", so you can tell
  them apart from the spoken lines. A spoken line you talked over is marked "Interrupted":
  the panel shows the whole answer, but you heard only its start. Say goodbye ("das war's, tschüss") and the call
  ends by itself. A decision the agent still needs stays visible in the chat. The agent
  gets the summary too, so you can simply continue in writing ("what did we just discuss?").
- **How an agent sounds:** in the agent's settings, *Voice in voice mode* sets its voice and
  speaking speed; *Listen* plays a short sentence with it before you save. Every agent can
  sound different, and new agents get different voices from the start. The choice applies
  to the agent's provider; with every other provider the agent keeps a voice of its own.
- **Backups** run every night and are kept for 14 days; *Settings → Backup* shows the last
  one. How to restore is described in [Data, files and backups](data-and-backups.md)

## Keyboard shortcuts

| Keys | Action |
|---|---|
| `⌘K` | Search |
| `⌘B` | Show or hide the sidebar |
| `Enter` / `Shift`+`Enter` | Send / new line |
| `Esc` | Stop the running answer |
