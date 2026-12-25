import type { EffortLevel, RuntimeInfo, RuntimeKind } from "../protocol.ts";
import type { ApprovalRequest, RuntimeEvent } from "../runtime/types.ts";
import type { FolderInfo, SessionSpec } from "./types.ts";
import type { PermissionState } from "../permissions.ts";
import type { PreparedWorkspace, RuntimeSessionRef } from "../workspace.ts";
import type { PortShare } from "../port-share.ts";

/** Bumped when hub and host can no longer talk to each other. */
export const HOST_PROTOCOL = 1;

/** A turn's input on the wire: images travel as bytes, the host stores them. */
export interface WireTurnInput {
  text: string;
  images: Array<{ mime: string; data: string }>;
  files?: Array<{ name: string; mime: string; data: string }>;
}

/** Requests from the hub to a host, answered with `res`. */
export type HostRequest =
  | { method: "workspace"; params: { agentId: string }; result: string }
  | { method: "inspect"; params: { folder: string }; result: FolderInfo }
  | { method: "workspace_prepare"; params: { agentId: string; projectDir: string }; result: PreparedWorkspace }
  | { method: "workspace_delete"; params: { agentId: string; projectDir: string | null }; result: null }
  | { method: "workspace_archive"; params: { agentId: string }; result: string | null }
  | { method: "workspace_restore"; params: { agentId: string; data: string }; result: null }
  | { method: "runtime_sessions_delete"; params: { sessions: RuntimeSessionRef[] }; result: null }
  | { method: "project_folder_delete"; params: { folder: string }; result: null }
  | { method: "open"; params: { sid: string; spec: SessionSpec; allowedTools: string[] }; result: null }
  | { method: "turn"; params: { sid: string; input: WireTurnInput }; result: null }
  | { method: "steer"; params: { sid: string; input: WireTurnInput }; result: boolean }
  | { method: "interrupt"; params: { sid: string }; result: null }
  | { method: "set_model"; params: { sid: string; model: string | null }; result: null }
  | { method: "set_effort"; params: { sid: string; effort: EffortLevel | null }; result: null }
  | { method: "close"; params: { sid: string }; result: null }
  | { method: "refresh"; params: Record<string, never>; result: RuntimeInfo[] }
  | { method: "unavailable"; params: { kind: RuntimeKind; model: string }; result: null }
  | { method: "permissions"; params: { action: "check" | "request" }; result: PermissionState }
  | { method: "read_file"; params: { path: string; roots: string[]; maxBytes: number }; result: { name: string; data: string } }
  | { method: "find_file"; params: { name: string; bases: string[] }; result: string | null }
  | { method: "secret"; params: { action: "set" | "has" | "delete"; service: string; account: string; value?: string }; result: boolean }
  | { method: "share_port"; params: { action: "share" | "stop"; port: number }; result: PortShare | null };

export type HostMethod = HostRequest["method"];
export type ParamsOf<M extends HostMethod> = Extract<HostRequest, { method: M }>["params"];
export type ResultOf<M extends HostMethod> = Extract<HostRequest, { method: M }>["result"];

/** Hub → host. */
export type HubToHost =
  | { t: "welcome"; protocol: number }
  | { t: "req"; id: number; method: HostMethod; params: unknown }
  | { t: "approval_result"; rid: string; decision: "allow" | "deny" | "always" }
  | { t: "allowed_tools"; sid: string; tools: string[] };

/** Host → hub. */
export type HostToHub =
  | { t: "hello"; protocol: number; hostId: string; name: string; version: string; runtimes: RuntimeInfo[] }
  | { t: "res"; id: number; ok: true; result: unknown }
  | { t: "res"; id: number; ok: false; error: string }
  | { t: "event"; sid: string; event: RuntimeEvent }
  | { t: "approval"; sid: string; rid: string; request: ApprovalRequest }
  | { t: "approval_cancel"; rid: string }
  | { t: "runtimes"; runtimes: RuntimeInfo[] };
