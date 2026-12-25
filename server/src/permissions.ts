import { spawnSync } from "node:child_process";
import { existsSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { PermissionState } from "./protocol.ts";

export type { PermissionState };

const CHECK = `
ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
JSON.stringify({ screen: $.CGPreflightScreenCaptureAccess(), ax: $.AXIsProcessTrusted() });
`;

// Asking adds the service to the lists in System Settings, so the user only has to switch it on.
const REQUEST = `
ObjC.import("CoreGraphics"); ObjC.import("ApplicationServices");
ObjC.bindFunction("CGRequestScreenCaptureAccess", ["bool", []]);
ObjC.bindFunction("CGPreflightScreenCaptureAccess", ["bool", []]);
const ax = $.AXIsProcessTrustedWithOptions($({ AXTrustedCheckOptionPrompt: true }));
const screen = $.CGPreflightScreenCaptureAccess() || $.CGRequestScreenCaptureAccess();
JSON.stringify({ screen: screen, ax: ax });
`;

/** A real (silent) screenshot into a temp file: works only with the screen recording right. */
function canCaptureScreen(): boolean {
  const file = join(tmpdir(), `bustlebox-capture-check-${process.pid}.png`);
  try {
    const out = spawnSync("/usr/sbin/screencapture", ["-x", "-t", "png", file], { timeout: 15_000 });
    return out.status === 0 && existsSync(file) && statSync(file).size > 0;
  } catch {
    return false;
  } finally {
    rmSync(file, { force: true });
  }
}

export function permissions(action: "check" | "request"): PermissionState {
  // Release builds run inside "Bustlebox Service.app", listed as "Bustlebox"; development runs a bare node.
  const bundle = process.execPath.match(/^(.*\.app)\/Contents\/MacOS\//)?.[1];
  const program = bundle ? { program: "Bustlebox Service", programPath: bundle } : { program: basename(process.execPath), programPath: process.execPath };
  if (process.platform !== "darwin") return { screenRecording: null, accessibility: null, ...program };
  const out = spawnSync("/usr/bin/osascript", ["-l", "JavaScript", "-e", action === "request" ? REQUEST : CHECK], { encoding: "utf8", timeout: 15_000 });
  try {
    const parsed = JSON.parse(out.stdout.trim()) as { screen: boolean; ax: boolean };
    // The preflight answers "no" from a helper process even when the right is granted.
    // What counts is whether a tool of the service can take a screenshot: try one.
    return { screenRecording: !!parsed.screen || canCaptureScreen(), accessibility: !!parsed.ax, ...program };
  } catch {
    return { screenRecording: null, accessibility: null, ...program };
  }
}
