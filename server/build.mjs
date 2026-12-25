// Bundles the server into a single ESM file for the desktop app.
import { readFileSync } from "node:fs";
import { build } from "esbuild";

// One version for app, service and web app: the one in tauri.conf.json.
const { version } = JSON.parse(readFileSync(new URL("../app/src-tauri/tauri.conf.json", import.meta.url), "utf8"));

await build({
  entryPoints: ["src/main.ts"],
  outfile: "dist/server.mjs",
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node24",
  sourcemap: false,
  legalComments: "none",
  // Optional native accelerators of ws; ws works without them.
  external: ["bufferutil", "utf-8-validate"],
  banner: {
    // CommonJS dependencies bundled into ESM need require().
    js: "import { createRequire as __bbCreateRequire } from 'node:module'; const require = __bbCreateRequire(import.meta.url);",
  },
  define: { __BUSTLEBOX_VERSION__: JSON.stringify(version) },
  logLevel: "info",
});
