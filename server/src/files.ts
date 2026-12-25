import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { AttachmentRef } from "./protocol.ts";

const EXTENSIONS: Record<string, string> = {
  "image/png": "png",
  "image/jpeg": "jpg",
  "image/gif": "gif",
  "image/webp": "webp",
  "image/svg+xml": "svg",
  "application/pdf": "pdf",
  "text/plain": "txt",
  "text/markdown": "md",
  "text/html": "html",
  "text/csv": "csv",
  "application/json": "json",
  "application/zip": "zip",
  "video/mp4": "mp4",
  "video/quicktime": "mov",
  "video/webm": "webm",
  "video/x-m4v": "m4v",
  "audio/mpeg": "mp3",
};

/** Mime type from a file name (files agents share). */
export function mimeFor(name: string): string {
  const ext = name.toLowerCase().split(".").pop() ?? "";
  const byExt: Record<string, string> = {
    png: "image/png", jpg: "image/jpeg", jpeg: "image/jpeg", gif: "image/gif", webp: "image/webp", svg: "image/svg+xml",
    pdf: "application/pdf", txt: "text/plain", md: "text/markdown", html: "text/html", htm: "text/html", csv: "text/csv",
    json: "application/json", zip: "application/zip", mp4: "video/mp4", mov: "video/quicktime", webm: "video/webm",
    m4v: "video/x-m4v", mp3: "audio/mpeg",
  };
  return byExt[ext] ?? "application/octet-stream";
}

export const MAX_UPLOAD_BYTES = 25 * 1024 * 1024;
/** Videos (screen recordings) are larger; the agent's computer gets them as a file. */
export const MAX_VIDEO_BYTES = 100 * 1024 * 1024;

export function uploadLimit(mime: string): number {
  return mime.startsWith("video/") ? MAX_VIDEO_BYTES : MAX_UPLOAD_BYTES;
}

/** Content-addressed file store: <dataDir>/files/<sha256>.<ext> */
export class FilesStore {
  private readonly dir: string;

  constructor(dataDir: string) {
    this.dir = join(dataDir, "files");
    mkdirSync(this.dir, { recursive: true });
  }

  pathFor(ref: Pick<AttachmentRef, "sha256" | "mime">): string {
    if (!/^[a-f0-9]{64}$/.test(ref.sha256)) throw new Error("invalid sha256");
    return join(this.dir, `${ref.sha256}.${EXTENSIONS[ref.mime] ?? "bin"}`);
  }

  /** Removes the stored file (all extensions it may have been saved with). */
  remove(sha256: string): void {
    if (!/^[a-f0-9]{64}$/.test(sha256)) return;
    for (const name of readdirSync(this.dir)) if (name.startsWith(`${sha256}.`)) rmSync(join(this.dir, name), { force: true });
  }

  save(data: Buffer, name: string, mime: string): AttachmentRef {
    const sha256 = createHash("sha256").update(data).digest("hex");
    const ref: AttachmentRef = { sha256, name: name.slice(0, 200) || "file", mime, size: data.length };
    const path = this.pathFor(ref);
    if (!existsSync(path)) writeFileSync(path, data);
    return ref;
  }
}
