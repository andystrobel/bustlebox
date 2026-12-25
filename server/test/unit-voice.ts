// Voice conversations: create, assign messages, end (docs/voice.md, data model).
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import type { Message } from "../src/protocol.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const db = new Database(mkdtempSync(join(tmpdir(), "bb-voice-")), "voice.db");
const agent = db.insertAgent({
  name: "Juno", avatar: null, systemPrompt: "", runtime: "claude", model: null, effort: null, responseStyle: "normal",
  responseLanguage: null, followupMode: "steer", permissionMode: "auto", allowedTools: [], hostId: "h1", accessProfileId: null,
});
const project = db.insertProject({ agentId: agent.id, title: "Rechnungen", kind: "project", folder: null });
const base = { projectId: project.id, attachments: [], mentions: [], mode: null, delivery: null, streaming: false, model: null } as const;

// Create
const call = db.insertVoiceSession({ projectId: project.id, agentId: agent.id, provider: "openai" });
check("new call is running", call.endedAt === null && call.taskCount === 0 && call.summary === null);
check("active call is found", db.activeVoiceSession(project.id)?.id === call.id);

// Assign
const chat = db.insertMessage({ ...base, role: "user", agentId: null, parts: [{ type: "text", text: "Normale Nachricht" }] });
check("ordinary messages have no call", chat.voiceSessionId === null && db.getMessage(chat.id)!.voiceSessionId === null);
const said = db.insertMessage({
  ...base, role: "user", agentId: null, voiceSessionId: call.id,
  parts: [{ type: "voice", speaker: "user", text: "Prüf bitte den Vertrag mit Muster GmbH" }],
});
const answered = db.insertMessage({
  ...base, role: "agent", agentId: agent.id, voiceSessionId: call.id,
  parts: [{ type: "voice", speaker: "agent", text: "Mach ich, ich gebe es weiter." }],
});
const task = db.insertMessage({ ...base, role: "user", agentId: null, voiceSessionId: call.id, parts: [{ type: "text", text: "Prüfe den Vertrag mit Muster GmbH." }] });
db.countVoiceTask(call.id);
const lines = db.listVoiceMessages(call.id);
check("call lists its messages in order", lines.map((m) => m.id).join() === [said.id, answered.id, task.id].join(), `${lines.length}`);
check("voice id survives a reload", db.getMessage(said.id)!.voiceSessionId === call.id);
check("project history still has all messages", db.listMessages(project.id).length === 4);
check("transcript lines are searchable", db.search("Muster GmbH").some((h) => h.messageId === said.id));
const textOf = (m: Message) => m.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
check("transcript lines carry no prompt text", textOf(db.getMessage(said.id)!) === "" && textOf(db.getMessage(answered.id)!) === "");

// End
const ended = db.endVoiceSession(call.id, "Vertrag Muster GmbH geprüft.");
check("ended call has end time and summary", ended.endedAt !== null && ended.summary === "Vertrag Muster GmbH geprüft." && ended.taskCount === 1);
check("no active call after the end", db.activeVoiceSession(project.id) === undefined);
const again = db.endVoiceSession(call.id);
check("ending twice keeps the first end and the summary", again.endedAt === ended.endedAt && again.summary === ended.summary);
check("calls of the project", db.listVoiceSessions(project.id).length === 1);

// Deleting the project removes its calls (and their messages via the project).
db.deleteProject(project.id);
check("calls go with the project", db.getVoiceSession(call.id) === undefined);
db.close();
if (!ok) process.exit(1);
