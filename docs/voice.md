# Voice

> Sections marked *planned* are not built yet.

Voice mode lets you talk to an agent like on a phone call. A fast realtime speech model is
the agent's **voice** (it listens, answers within a second and can be interrupted). The
agent itself stays the **worker**: it does the actual work through its usual runtime
(Claude Code, Codex or Gemini) and subscription. When you ask for something during the
call, the voice hands the task to the agent and keeps talking with you; when the agent is
done, has a question or fails, the voice tells you.

## Data model

A call is a **voice session**: one row in `voice_sessions`.

| Column | Meaning |
|---|---|
| `id` | Id of the call |
| `project_id` | Project the call belongs to (deleted with it) |
| `agent_id` | Agent you talk to (deleted with it) |
| `provider` | Realtime speech provider: `openai` or `xai` |
| `started_at`, `ended_at` | Start and end (milliseconds); `ended_at` is empty while the call runs |
| `summary` | Short summary written when the call ends |
| `task_count` | Tasks the voice handed to the agent during the call |

There is at most **one running call per project**; starting a second one is refused.

Messages that belong to a call carry its id in `voice_session_id` (`Message.voiceSessionId`
in `server/src/protocol.ts`). Two kinds:

- **Transcript lines**: what you said and what the voice said. They are messages with a
  single part of type `voice` (`speaker`: `user` or `agent`, `text`). On purpose not a
  `text` part: transcript lines never reach an agent's prompt as chat messages, so the
  agent is not flooded with small talk. They are found by the search.
- **Tasks**: what the voice handed to the agent. These are normal user messages (text
  parts) with the call's id, so they run in the agent's session like any chat message and
  the agent keeps the context afterwards.

Ending a call keeps the first end time; ending again does not change it.

## API

| Request | Effect |
|---|---|
| `GET /api/projects/:id/voice-sessions` | Calls of a project, oldest first |
| `POST /api/voice/session` `{ projectId, agentId? }` | Start a call (default agent: the project owner), see *Architecture* |
| `GET /api/voice-sessions/:id` | `{ session, messages }`: the call with its transcript and tasks |
| `POST /api/voice-sessions/:id/transcript` `{ speaker, text }` | Add a transcript line. 409 once the call has ended |
| `POST /api/voice-sessions/:id/end` `{ summary? }` | End the call |

Clients get `voice.upserted` events when a call starts or ends and `message.upserted` for
each transcript line.

## Settings

*Settings → Voice* holds everything a call needs:

- **Voice mode on/off.** On by default. Off hides the call button in the chat.
- **Default provider for all agents:** OpenAI Realtime (default, recommended), OpenAI
  GPT-Live, xAI Grok Voice or Google Gemini Live. An agent can use another one (see
  "Provider per agent").
- **Dictation recognition:** OpenAI or the device's own (see "Dictation").
- **API key per provider.** The hub checks a new key with the provider before storing it
  (a wrong key, a key without access to the realtime models, missing credit or an
  unreachable provider each get a clear message) and keeps it in its own Keychain
  (service `bustlebox-voice`, account = provider). The key never goes into the database, a
  file, a log or any answer to the apps; they only learn *whether* a key is stored. During a
  call a device gets a short-lived token instead (see below).

The state reaches the apps as `ServerInfo.voice` (`enabled`, `provider`, `configured`,
`keys`). `configured` false while voice mode is on = the call button shows a warning and
opens these settings. Each key card shows live what its key serves right now (calls by
default, calls of agents with their own provider, dictation); removing a key that is in use
asks first and says what happens instead.

## Provider per agent

`Agent.voiceProvider` (column `agents.voice_provider`, NULL = default) lets one agent speak
through Gemini Live and another through OpenAI Realtime. The agent settings offer *Default
(…)* plus every provider with a stored key; the voice list below follows the choice.
`callProvider(agent, voice)` in `protocol.ts` decides for the hub (call start, sample) and
the app (call button) alike: the agent's own provider when its key is stored, otherwise the
default. A deleted key therefore never breaks an agent's calls, it falls back to the default,
and the agent settings say so. The call records the provider it actually used.

| Request | Effect |
|---|---|
| `PUT /api/voice/settings` `{ enabled?, provider?, dictationEnabled?, dictationEngine? }` | Change the settings |
| `PUT /api/voice/keys/:provider` `{ key }` | Check and store a key; 422 with `check.reason` if it does not work |
| `POST /api/voice/keys/:provider/check` | Check the stored key |
| `DELETE /api/voice/keys/:provider` | Remove a key |

## Architecture

```
            ┌──────────── app (browser / desktop) ────────────┐
 microphone │ PCM 24 kHz ──►  WebSocket to the provider  ──► │ speaker
            └───────▲───────────────┬─────────────────────────┘
       token + config│               │ transcript, tool calls (bridge)
                     │               ▼
                    hub ──── tasks ────► the agent's session (Claude Code / Codex / Gemini)
```

- **Two roles.** The realtime model is only the **voice**: it listens, answers within about
  a second, can be interrupted, and hands every piece of real work to the agent with a few
  tools (`give_task`, `steer`, `get_status`, `cancel_task`, `decide`; see *Bridge*). The **agent** does the work in
  its normal session with its normal subscription and tools. That includes memory and
  instructions: the voice has neither, so a spoken "remember this" or "talk to me like this
  from now on" also goes to the agent as a task; the voice's instructions say so explicitly,
  otherwise the voice model answered by itself that it cannot remember anything.
- **Starting a call** (`POST /api/voice/session`): the hub checks that voice mode is on and
  the provider has a key, mints a **short-lived token** with the provider (60 seconds, only
  needed to open the connection; an open call keeps running) and records the call. It
  answers with the call, the connection (`url`, `protocols` carrying the token, `model`,
  `expiresAt`) and `config`, the `session.update` event the app sends first. The API key
  never leaves the hub.
- **One protocol for both providers.** OpenAI and xAI both speak the OpenAI Realtime events
  over a WebSocket; `server/src/voice-realtime.ts` hides the differences:

  | | OpenAI | xAI |
  |---|---|---|
  | Model | `gpt-realtime-2.1` | `grok-voice-latest` |
  | Token | `POST /v1/realtime/client_secrets` | `POST /v1/realtime/client_secrets` |
  | Browser auth | subprotocols `realtime`, `openai-insecure-api-key.<token>` | subprotocol `xai-client-secret.<token>` |
  | Voices | marin (default), cedar, alloy, ash, ballad, coral, echo, sage, shimmer, verse | eve (default), ara, rex, sal, leo |
  | Speed | 0.25–1.5 | 0.7–1.5 |

  WebSocket instead of WebRTC because xAI offers only WebSockets; the audio is 24 kHz PCM
  both ways.
- **Persona.** The voice's instructions contain the agent's name and system prompt (its
  character), the project title and instructions, the project summary, the recent history
  (`voiceHistory` in `voice.ts`: the last three calls with this agent, their summary or what was
  said, and up to twelve chat messages the summary does not cover yet, because it is only
  written a while after the last message), the user's name and
  the rules of a spoken conversation: short sentences, never read out Markdown, code or
  paths, never invent results, pass on what the agent reports.
- **Turn taking:** the provider detects the end of speech (server VAD), transcribes what the
  user said and stops talking when interrupted.
- **Errors** come back as codes the app explains: `voice_disabled`, `voice_not_configured`,
  `call_running`, `provider_invalid`, `provider_quota`, `provider_unreachable`,
  `provider_error`.

Measured on 2026-12-04 (text in, first audio out, including the connection): OpenAI about
1.6 s, xAI about 1.2 s.

Tests: `test/run-e2e.sh voice` (both providers, real keys), `test/e2e-voice-expiry.ts`
(tokens expire), `test/unit-voice-settings.ts`.

## Call screen

- **Call button** in the composer, next to *Send* (phone icon). Hidden when voice mode is
  off; with voice mode on but no key it carries a small warning badge and opens
  *Settings → Voice*. One call at a time.
- **Call view** (`app/src/components/voice/call-view.tsx`): on the computer a floating card
  (340 px) over the app, so the chat stays visible while the agent works. It is dragged by its
  header and settles in the nearest corner, remembered on this device; *Show large* switches to
  the full screen and back. On the phone the full screen, which shrinks to a pill at the top.
  The card links to the call's chat when another project is open and shows when the agent
  waits for a decision. In the sidebar the agent's status dot becomes a red badge with sound
  waves while the call runs (`useInCall`). Both views show the agent's
  picture, name, duration and status. A ring around the picture shows what happens:
  breathing grey = listening, green = hearing you (it pulses with your voice), spinning
  grey = thinking, steady = speaking (pulses with the voice), spinning amber = the agent
  works (this wins over thinking, so the ring is amber whenever the agent works and the
  voice is not speaking or hearing you). Buttons: mute, live captions (remembered on this device),
  sound off, hang up.
- **Audio** (`app/src/lib/voice-call.ts`): microphone with echo cancellation, noise
  suppression and auto gain via `getUserMedia`, captured as 24 kHz PCM by an AudioWorklet
  (`app/public/voice-capture-worklet.js`) and streamed to the provider; the answer is played
  back gap-free. The microphone is asked for first, so the permission prompt appears right
  away.
- **Echo gate** (`app/src/lib/echo-gate.ts`): the browser's echo cancellation does not catch
  all of the voice's own audio on every device (seen on Macs with built-in speakers). What
  slips through reaches the provider as speech: the voice stops mid-sentence and later answers
  its own words, which then also show up as yours in the transcript. While the voice is
  audible, the app sends silence instead of the microphone unless the microphone is clearly
  louder (2.5×) than the expected echo for about 120 ms. The expected echo is the playback
  level times the speaker-to-microphone coupling, learned during the call (starting at "no
  cancellation", never below 5 %). When the gate opens, the last ~240 ms it held back go first,
  so the start of your words is not lost; it stays open until the voice is quiet. Sound off
  means no playback, so the gate stays out of the way. Test: `tsx test/unit-echo-gate.ts`.
- **Interrupting:** as soon as the provider hears you, playback stops at once and the
  provider is told how much of its answer you heard (`conversation.item.truncate`), so it
  does not assume you heard the rest.
- **Signals:** a rising two-tone when the call is connected, a falling one when it ends.
- **Phone web app:** when the screen locks or the app goes to the background, the browser
  takes the microphone away. The call ends cleanly and the screen says why, instead of
  hanging silently.
- **Transcript:** every finished line, yours and the voice's, is saved to the call as it
  comes (`POST /api/voice-sessions/:id/transcript`).
- **Desktop app:** macOS asks for the microphone on the first call
  (`NSMicrophoneUsageDescription`). The app is signed under the hardened runtime with the
  entitlement `com.apple.security.device.audio-input` (`scripts/app.entitlements`); without
  it macOS denies the microphone without asking, and `scripts/make-dmg.sh` refuses to ship a
  build that lacks it. If access was denied, the call explains where to allow it (System
  Settings → Privacy & Security → Microphone) and opens that pane; in the browser it points to
  the site settings instead. The app's content security policy allows the provider WebSockets.
- **Errors** are explained on the call screen; the ones the settings can fix (no key,
  invalid key, quota) come with a button to *Settings → Voice*.

Measured on 2026-12-04 in Chrome with recorded speech as microphone input (end of speech to
first audio of the answer): OpenAI about 0.9 s, xAI about 0.5 s.

## Relay (GPT-Live, Gemini Live)

OpenAI Realtime and xAI are reached directly by the app with a short-lived token. OpenAI
GPT-Live (no browser tokens) and Google Gemini Live (own protocol) run through the hub
(`server/src/voice-relay.ts`): starting a call returns `connection.url =
/api/voice/relay?ticket=…` (one-time, 60 s); the app opens it on the hub and speaks the same
events it speaks with OpenAI Realtime. An adapter per provider translates both ways and holds
the provider connection with the key from the hub's Keychain. Audio then flows device → hub →
provider. Reports the app passes on carry `respond` (relay only), so the adapter knows
whether the voice should speak about them.

| Provider | Key | Reached | Voices | Tools |
|---|---|---|---|---|
| OpenAI Realtime (`openai`) | OpenAI | direct | 10 | function calls |
| OpenAI GPT-Live (`openai-live`) | OpenAI | relay | 28 in 9 languages (incl. German: Juni, Nuri, Flitz) | client delegation |
| xAI Grok Voice (`xai`) | xAI | direct | 5 | function calls |
| Google Gemini Live (`gemini`) | Gemini | relay | 30 | function calls |

**GPT-Live specifics.** With client delegation GPT-Live hands over without text
(`session.delegation.created`); the adapter takes what the user just said and calls the
voice tool `delegate` (only the words since the voice's last answer, not earlier small talk), which the bridge routes: answer to a pending permission question,
stop, status, an addition while the agent works, else a new task. Results go back as
`session.commentary.append` (spoken) or `session.thinking.append` (silent). GPT-Live sends no
events for speech start/end or the end of an answer, so the adapter detects them from the
audio level (barge-in, turn end); a goodbye in the user's words ends the call after the
answer. Voice samples use the documented greeting (`input` developer message). There is no
speed setting; a faster or slower pace is asked for in the instructions. The voice Flitz
currently plays an unrelated recording instead of the answer (at OpenAI) and is marked so.

**Gemini specifics.** Function calls for the voice's tools, speech and turn events from
Gemini, input resampled to 16 kHz. A connection lasts about ten minutes; on `goAway` the
adapter continues the session on a new connection with its resumption handle.

Test: `test/run-e2e.sh voice-relay` (`E2E_RELAY_PROVIDER=openai-live|gemini`; with Gemini
also the nudge). Timeline: `node_modules/.bin/tsx test/unit-voice-trace.ts`.

## Speech recognition in calls

- **Turn end (xAI):** Grok's default ends the user's turn after 500 ms of silence, which cut
  people off while thinking. Calls set `silence_duration_ms: 800` (threshold stays at Grok's
  0.85). OpenAI Realtime uses 550 ms.
- **Names:** the call passes the agents' names, the user's name and the project title to the
  recognition, so a name like "Juno" is not heard as a similar word: xAI as
  `transcription.keyterms` (max. 100 × 50 characters), OpenAI Realtime as transcription
  `prompt`. Relayed providers (GPT-Live, Gemini) have no such field.
- **Vocabulary** (Settings → Language → *Vocabulary*, setting `voice_terms`, `VoiceSettings.terms`):
  the user's own names and terms as tags (Enter or comma adds one, × or Backspace in the empty
  field removes, a pasted list adds every word; max. 80 terms × 50 characters, duplicates
  refused). One list for every provider: xAI and OpenAI Realtime get it with the automatic
  names in the recognition field above; dictation through OpenAI gets it at the front of the
  transcription prompt (cut at 800 characters); every voice also gets it as a line in its
  instructions, the only way for GPT-Live and Gemini (the voice understands the word, the
  transcript may still differ). The system recognition takes nothing.
- **Interrupted lines:** when the user (or what the voice takes for them) talks over the
  voice, the transcript still gets the voice's whole answer, but the line is marked
  `interrupted` and the call panel says that not all of it was heard.

## Call timeline

To find out where a call hangs, the hub writes a timeline of every call to
`<data folder>/logs/voice-calls.log` (`server/src/voice-trace.ts`): one JSON line per event
with time, call id, source and event type, never words, audio or file names. Sources are the
bridge (call start and end, the voice's tools, each report and whether it is spoken), and for
relayed calls the app's events, the provider's events and what the relay passes to the app.
For directly reached providers (OpenAI Realtime, xAI) the app reports its side through
`POST /api/voice-sessions/:id/trace` (source `app`, event names only): `speech_started`
(with `during playback` when it cut the voice off), `speech_stopped`, `playback interrupted`,
`response.created`, `response.done` and provider errors.
Repeats in a row (audio chunks) are folded: the first is written, then one line `×N last`
with the time of the last one, so you see when a stream ended. The file is kept under 2 MB; the previous one stays as `.1`.

## Calls left open

One running call per project (unique index). A call nobody ends (tab reloaded, app quit,
network gone) does not block the project: the page ends it on `pagehide`, the next start in
the project takes it over (`CallStart.ended`), and the hub ends open calls when it starts.
Only the project's own agent can be called. A start whose token the provider refuses leaves
no call behind.

## Bridge

To the user the voice *is* the agent: it says "I" and never speaks of handing work over or
of "the agent". Behind the scenes it does no work itself: its tools hand the work to the
agent's real session, and what comes back arrives as `[Work]` messages, which the voice says
as its own result (`server/src/voice-bridge.ts`). It keeps answers to one or two sentences,
confirms a task with a few words ("Mach ich.") and stays quiet while the work runs.

**Tools of the voice.** The provider calls them in the app; the app sends each call to the
hub (`POST /api/voice-sessions/:id/tool` `{ name, args }`) and returns the answer to the
voice as the tool's output. They answer at once, so the voice keeps talking while the
agent works.

| Tool | Effect |
|---|---|
| `give_task { task }` | A user message in the agent's real session, marked with the call's id. While the agent is busy it waits for the running task. If the agent's computer is not connected, the task waits in the hub and the answer says so (`status: "offline"`), so the voice does not pretend to work on it. Counts as a task of the call |
| `steer { message }` | Adds to the running task (like *Steer* in the chat). When nothing runs it becomes a new task (same answer as `give_task`): a refusal made the voice comment on it ("starting over"). Gemini cannot take input during a turn: there it waits for the next one (`status: "queued"`) |
| `get_status` | Working, waiting for a decision or idle; the last three steps; the text so far or the last result |
| `cancel_task` | Stops the running task |
| `end_call` | Hangs up after the goodbye has been spoken. Only when the user clearly ends the call ("das war's", "tschüss"), not on a "danke" in the middle. Handled in the app, not on the hub |
| `decide { decision, id }` | `allow` or `deny` for the permission question with that id. Only the question that was read out, and `allow` only when the user said something after it: the voice cannot grant permissions on its own or from quoted text |

The agent gets a short note before every task or steer from a call: it was said in a voice
call, so it ends its reply with one or two plain sentences that can be spoken (the result
or its question).

**Reports back.** The bridge watches the agent's session during the call and sends
`voice.event` `{ sessionId, text, respond }` to the apps. The app holding the call hands
the text to the voice as a message starting with `[Work]`; with `respond` the voice
speaks about it. What is reported:

| Event | Spoken |
|---|---|
| The agent started | no (context only; the voice already said it is on it) |
| A tool call runs longer than 12 s | no (context only, at most once every 30 s; the user sees that the agent works) |
| The agent asks for permission | yes, at once; the answer goes back with `decide` |
| The agent is done (its answer, up to 1500 characters, the end first) | yes, at once; a question in it is asked to the user, the answer goes back with `give_task` |
| The agent failed or was stopped | yes, at once |

"Done" means the turn is over (the agent is idle again), not that a message closed: a steer
or an @mention closes the running reply mid-turn. The bridge collects the closed messages of
the turn and reports them together once.

**Chat during a call.** A message the user writes in the chat while a call runs goes to the
agent like any chat message (the agent's answer is reported like a task's result). The voice
gets it as context, starting with `[Chat]` instead of `[Work]`, so it knows what "I sent it
to you" means and does not hand the same thing over again (`onChatMessage` in
`voice-bridge.ts`). Test: `test/run-e2e.sh voice-bridge` (1b), `test/unit-voice-history.ts`.

Reports that are not urgent keep at least 5 s apart. The voice only speaks one answer at a
time: a report that comes while it speaks or while the user talks waits for the end of the
answer (`requestResponse` in `app/src/lib/voice-call.ts`).

**Nudge.** A voice sometimes takes a report in and stays silent (seen with Gemini after a
task it handed over without a word). If nothing is said within 3 s of a report it should
speak about, and the user is not talking, the app asks the voice once more: directly reached
providers get another `response.create`, relayed ones a `response.nudge`, which the Gemini
adapter turns into a short prompt to tell the user now. GPT-Live drives its answers itself
and ignores it. Audio from the voice, a new answer or the user speaking cancels the nudge.

Works with every runtime, because it uses the same session as the chat. Claude's
multiple-choice dialog (`AskUserQuestion`) is switched off everywhere: nobody could answer
it, and it blocked the turn; Claude asks in its reply instead, as in a chat.

Tests: `test/run-e2e.sh voice-bridge` (`E2E_RUNTIMES=claude,codex`): read the README and
say the version, a failing task, a question back and the answer, steering while it works
plus the long-tool report, cancelling, and for Claude a permission question decided by voice.

## Dictation

Settings → Language (*Sprache*) has three parts: voice calls (on/off, default provider),
dictation (on/off, `dictation_enabled`, and the recognition, `dictation_engine`) and the
provider keys both share.

The recognition is an explicit choice (`VoiceSettings.dictationEngine`): **OpenAI**
(default, recommended, needs the OpenAI key) or **System
recognition** (no key, weaker with names and terms). OpenAI without a key falls back
to the system recognition, and the settings card says so with a button to the key.

The microphone button in the composer (`DictationButton`, `app/src/lib/dictation.ts`): press,
speak, press again; the text lands in the input field after what is already there, nothing is
sent. Two ways, chosen per device:

- **Through the hub** when OpenAI is chosen and its key is stored (`VoiceSettings.dictation`): the app records
  (MediaRecorder: WebM/Opus in Chrome, MP4 in Safari) and sends the audio to
  `POST /api/voice/transcribe?projectId=&language=` (raw body, `Content-Type` = its format,
  up to 20 MB). The hub calls OpenAI `gpt-4o-transcribe` with the key from its Keychain and a
  hint with all agent names and the project title, so names and terms are spelled right.
- **On the device** (system recognition chosen, or no key): the Web Speech API (`SpeechRecognition`), with the text
  appearing while you speak. Safari on the phone and Chrome have it; the desktop app declares
  `NSSpeechRecognitionUsageDescription` for it. A device with neither shows no button.

A denied microphone shows where to allow it. Tests: `test/run-e2e.sh dictation` (German and
English audio from `say`, with "Milo", "Ivy", "Tauri") and a browser test with the same
audio through Chrome's fake microphone.

## In the chat

A call is one row in the project chat (`CallRow` in `app/src/components/chat/message-list.tsx`),
where it began, like an agent exchange: both avatars, "Voice call · 12 min · 3 tasks · 14:02",
and a green dot with the running length while it runs (also before anything was said). All
messages with the call's `voiceSessionId` are folded into it: transcript lines, tasks, and the
agent's answers to them (a turn whose delivered messages all come from one call belongs to it,
`SessionManager.voiceCallOf`). Approvals still pending stay visible above the row. A click
opens the side panel: what was said and the agent's results (tool calls can be opened). Every entry there has the same small avatar; written results carry a "Result" label and the model, so they stand apart from the spoken lines. The summary and the task texts are not shown there: the summary is for the agent, and a task is the voice's paraphrase of what the user just said. The
app loads the calls per project (`GET /api/projects/:id/voice-sessions`) and follows
`voice.upserted`.

**Summary.** When a call ends, the hub writes a short summary (topics, tasks, results, open;
in the call's language) with the agent's runtime and access, like the project follow-up
(`Summarizer.summarizeCall`), stores it on the call and sends `voice.upserted`. The project
follow-up then also reads what was said in calls.

**The agent remembers.** With its next turn, the agent's session gets the calls that ended
since its last reply: their summary, or what was said while the summary is still being
written. A fresh session gets the last three calls (`voiceCallsContext` in `sessions.ts`).
Tests: `test/run-e2e.sh voice-context` (Claude and Codex): the answer to a task belongs to
the call, the summary is written, and afterwards the agent knows in the text chat what was
discussed, also after a session restart.

## Results in the chat

What is *said* stays in the call; what the agent *makes* during a call goes into the chat,
because it is something to find again later, not part of the conversation. A result is an
ordinary agent message without `voiceSessionId`, marked with a `call_result` part
(`{ sessionId, files }`); the chat shows "From the voice call" above it (a click opens the
call) and the call's side panel lists its results under "Results in the chat" (a click jumps
there). The agent's spoken answer itself stays in the call, so the chat is not filled with
"on it" and status lines.

- **Files:** files the agent writes while working on a task from a call are listed in the
  result (`writtenFiles` in `sessions.ts`: Claude Code's Write/Edit/MultiEdit/NotebookEdit,
  Codex's file changes) and open like paths in its answers. Files it shares with `share_file`
  during a call are attached to the result instead of the hidden answer. Gemini CLI reports
  edits without a reliable path: there the agent names its files with `post_to_chat`.
- **Texts:** the hub tool `post_to_chat { text }` (only during a task from a call, refused
  otherwise) puts a text the user should read or keep into the chat: a draft, a list, a longer
  answer. The task hint tells the agent to answer a question for the ear (two or three plain
  sentences, answer first, no lists or side findings) and to use `post_to_chat` only when the
  user asks for something to read or keep, or a result is too long to say; then it only says
  briefly that it is in the chat instead of having it read out. When an agent writes such a text into its answer anyway
  (long, or structured with headings, lists, tables or bold labels: `isDocument`), the answer
  is copied into the result too as a safety net; the voice still says the essentials.
- One result message per turn: texts, files and shared files of the same turn are collected in
  it (`SessionManager.addCallResult`); it is created only once there is something to show.
- **During the call** the call card shows "New in the chat: ideen.md" for a few seconds (a click
  opens the call's chat).

Test: `test/run-e2e.sh voice-results` (Claude and Codex): a written file and a draft land in the
chat, the spoken answer stays in the call, nothing is marked outside a call.

## Voices

Every agent has its own voice and speaking speed per provider (`Agent.voices`, column
`agents.voices` as JSON), set in the agent settings under *Voice in voice mode*. The block
shows the provider the agent's calls use; every other provider keeps its own choice, so
switching providers needs no change and never fails.

| Provider | Voices | Speed |
|---|---|---|
| OpenAI | marin, cedar, alloy, ash, ballad, coral, echo, sage, shimmer, verse | 0.25 to 1.5 |
| xAI | eve, ara, rex, sal, leo | 0.7 to 1.5 |

- **New agents** get, per provider, the default voice the fewest agents use yet (OpenAI:
  marin, cedar, coral, ash, sage, verse; xAI: eve, rex, ara, leo, sal; Gemini: Kore, Puck,
  Aoede, Charon, Leda, Orus), at speed 1, so they do not all sound the same
  (`voicesForNewAgent`). GPT-Live voices each belong to one language, so its defaults follow
  the app language (German: juni, nuri; English and others without own voices: marin, gleam,
  halo, meridian; see `defaultVoicesByLanguage`). The settings show each GPT-Live voice's
  language, stored as a BCP 47 tag and named in the app language.
- **Existing agents** without a voice get one when the hub starts, derived from their id
  (`withAllVoices`). A stored voice the provider no longer offers falls back the same way;
  speeds are clamped to the provider's range (`voiceFor`).
- **Calls** use the agent's voice and speed in the `session.update` (OpenAI:
  `audio.output.voice` and `.speed`; xAI: `voice` and `audio.output.speed`).
- **Listen:** `POST /api/agents/:id/voice-preview` `{ provider?, voice? }` returns a
  short-lived connection, a config and one sentence ("Hallo, ich bin Nova. So klinge ich, …").
  The app plays it over the same realtime connection a call uses, so the sample sounds
  exactly like a call; with `voice` it tries a choice before it is saved. No microphone,
  nothing is recorded (`app/src/lib/voice-preview.ts`).
- `PATCH /api/agents/:id` with `voices` refuses a voice the provider does not offer or a
  speed out of its range (400).

Tests: `test/unit-voice-choice.ts` (defaults, clamping, storage) and
`test/run-e2e.sh voice-preview` against both providers: different voices for new agents,
the sentence is spoken, and the speed is audible in the recording (the same sentence takes
about 6 s at 0.75 and 2.5 s at 1.5).
