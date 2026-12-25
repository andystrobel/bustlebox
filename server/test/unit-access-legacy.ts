// The first Bustlebox accesses (Bedrock only) are read as variable lists, the key stays where it is.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Database } from "../src/db/database.ts";
import { accessEnv } from "../src/runtime/access-profiles.ts";

const dir = mkdtempSync(join(tmpdir(), "bb-legacy-"));
const db = new Database(dir);
db.db
  .prepare("INSERT INTO access_profiles (id, name, kind, host_id, region, extra_env, created_at, updated_at) VALUES (?, ?, 'bedrock', 'h1', 'eu-central-1', ?, 1, 1)")
  .run("p-legacy-1", "Old", JSON.stringify({ CLAUDE_CODE_USE_BEDROCK: "1", ANTHROPIC_DEFAULT_OPUS_MODEL: "eu.model" }));
const p = db.getAccessProfile("p-legacy-1")!;
const env = accessEnv(p);
const token = env.env.AWS_BEARER_TOKEN_BEDROCK;
const ok =
  p.runtime === "claude" &&
  p.variables.map((v) => v.name).join(",") === "CLAUDE_CODE_USE_BEDROCK,AWS_REGION,AWS_BEARER_TOKEN_BEDROCK,ANTHROPIC_DEFAULT_OPUS_MODEL" &&
  token?.kind === "keychain" && token.service === "bustlebox-bedrock" && token.account === "p-legacy-1" &&
  env.env.AWS_REGION?.kind === "literal" && env.unset?.includes("ANTHROPIC_API_KEY") === true;
console.log(`[${ok ? "PASS" : "FAIL"}] legacy Bedrock access: ${JSON.stringify(p.variables)} ${JSON.stringify(env)}`);
db.close();
rmSync(dir, { recursive: true, force: true });
process.exit(ok ? 0 : 1);
