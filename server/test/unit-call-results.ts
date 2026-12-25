// Files a voice-call task wrote (docs/voice.md, "Results in the chat").
// Usage: node_modules/.bin/tsx test/unit-call-results.ts
import { isDocument, namedFiles, writtenFiles } from "../src/sessions.ts";
import type { MessagePart } from "../src/protocol.ts";

let ok = true;
const check = (name: string, pass: boolean, detail = "") => {
  ok &&= pass;
  console.log(`[${pass ? "PASS" : "FAIL"}] ${name}${detail ? `: ${detail}` : ""}`);
};
const tool = (name: string, summary: string, status: "done" | "error" | "running" = "done"): MessagePart => ({ type: "tool", id: summary, name, summary, status });

const files = writtenFiles([
  tool("Read", "/w/README.md"),
  tool("Write", "/w/ideen.md"),
  { type: "text", text: "Fertig." },
  tool("Edit", "/w/ideen.md"),
  tool("file_change", "/w/a.md, /w/b.md"),
  tool("Write", "/w/kaputt.md", "error"),
  tool("Bash", "echo hi > /w/x.txt"),
]);
check("writes (tools and shell), each file once, in order", JSON.stringify(files) === JSON.stringify(["/w/ideen.md", "/w/a.md", "/w/b.md", "/w/x.txt"]), files.join(", "));
check("nothing written, nothing listed", writtenFiles([tool("Read", "/w/README.md")]).length === 0);

check("a short spoken answer is not a document", !isDocument("Die Version ist 4.2.7. Soll ich noch etwas nachsehen?"));
check("a draft with bold labels and lines is a document", isDocument("Hier ist der Entwurf:\n\n**Betreff:** Treffen verschoben\n\nHallo Max,\n\nunser Treffen verschiebt sich.\n\n**Gruß** Sam"));
check("a list is a document", isDocument("Drei Ideen:\n- Sensor\n- Display\n- App\nFertig."));
check("a long text is a document", isDocument("x".repeat(800)));
const named = namedFiles("Liegt in `ideen.md` und `docs/plan.md`, nicht in `npm test` oder `~/x.md` oder `https://a.de/b.md`; nochmal `ideen.md`.");
check("files named in backticks", JSON.stringify(named) === JSON.stringify(["ideen.md", "docs/plan.md"]), named.join(", "));
const shell = writtenFiles([
  tool("command", "/bin/zsh -lc \"cat > ideen.md <<'EOF'\n# Ideen\nEOF\ncat ideen.md\""),
  tool("Bash", "echo hi | tee -a docs/log.md && ls 2>/dev/null > /dev/null"),
  tool("command", "grep x a.md > /tmp/out.txt"),
  tool("command", "cat README.md"),
]);
check("documents written by shell commands", JSON.stringify(shell) === JSON.stringify(["ideen.md", "docs/log.md"]), shell.join(", "));
console.log(ok ? "ALL PASS" : "SOME FAILED");
process.exit(ok ? 0 : 1);
