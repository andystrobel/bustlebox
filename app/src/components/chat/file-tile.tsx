import type { ComponentType, SVGProps } from "react";
import { IconFileZip as FileArchiveIcon, IconFileMusic as FileAudioIcon, IconBraces as FileBracesIcon, IconFileCode as FileCodeIcon, IconFile as FileIcon, IconPhoto as FileImageIcon, IconFileSpreadsheet as FileSpreadsheetIcon, IconFileText as FileTextIcon, IconMovie as FileVideoIcon } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

type Kind = "pdf" | "text" | "image" | "code" | "data" | "sheet" | "archive" | "audio" | "video" | "other";

const KINDS: Record<Kind, { icon: ComponentType<SVGProps<SVGSVGElement>>; tone: string }> = {
  pdf: { icon: FileTextIcon, tone: "bg-red-500/10 text-red-600 dark:text-red-400" },
  text: { icon: FileTextIcon, tone: "bg-blue-500/10 text-blue-600 dark:text-blue-400" },
  image: { icon: FileImageIcon, tone: "bg-green-500/10 text-green-600 dark:text-green-400" },
  code: { icon: FileCodeIcon, tone: "bg-violet-500/10 text-violet-600 dark:text-violet-400" },
  data: { icon: FileBracesIcon, tone: "bg-amber-500/10 text-amber-600 dark:text-amber-400" },
  sheet: { icon: FileSpreadsheetIcon, tone: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400" },
  archive: { icon: FileArchiveIcon, tone: "bg-muted text-muted-foreground" },
  audio: { icon: FileAudioIcon, tone: "bg-pink-500/10 text-pink-600 dark:text-pink-400" },
  video: { icon: FileVideoIcon, tone: "bg-orange-500/10 text-orange-600 dark:text-orange-400" },
  other: { icon: FileIcon, tone: "bg-muted text-muted-foreground" },
};

const BY_EXTENSION: Record<string, Kind> = {
  pdf: "pdf",
  md: "text", markdown: "text", txt: "text", rtf: "text", doc: "text", docx: "text", odt: "text", pages: "text",
  png: "image", jpg: "image", jpeg: "image", gif: "image", webp: "image", svg: "image", heic: "image", avif: "image", bmp: "image", tif: "image", tiff: "image",
  ts: "code", tsx: "code", js: "code", jsx: "code", mjs: "code", cjs: "code", py: "code", rs: "code", go: "code", swift: "code", kt: "code", java: "code",
  rb: "code", php: "code", c: "code", h: "code", cpp: "code", cs: "code", sh: "code", zsh: "code", html: "code", css: "code", scss: "code", sql: "code", dart: "code",
  json: "data", jsonl: "data", yaml: "data", yml: "data", toml: "data", xml: "data", ini: "data", env: "data",
  csv: "sheet", tsv: "sheet", xls: "sheet", xlsx: "sheet", numbers: "sheet", ods: "sheet",
  zip: "archive", tar: "archive", gz: "archive", tgz: "archive", "7z": "archive", rar: "archive", dmg: "archive",
  mp3: "audio", wav: "audio", m4a: "audio", aac: "audio", flac: "audio", ogg: "audio",
  mp4: "video", mov: "video", m4v: "video", webm: "video", mkv: "video", avi: "video",
};

export function fileExtension(name: string): string {
  const dot = name.lastIndexOf(".");
  return dot > 0 && dot < name.length - 1 ? name.slice(dot + 1).toLowerCase() : "";
}

/** The extension decides; the MIME type is only a fallback (uploads often arrive as octet-stream). */
export function fileKind(name: string, mime: string): Kind {
  const byExt = BY_EXTENSION[fileExtension(name)];
  if (byExt) return byExt;
  if (mime === "application/pdf") return "pdf";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("audio/")) return "audio";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("text/")) return "text";
  return "other";
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function FileTypeIcon({ name, mime, className }: { name: string; mime: string; className?: string }) {
  const { icon: Icon, tone } = KINDS[fileKind(name, mime)];
  return (
    <span className={cn("grid size-8 shrink-0 place-items-center rounded-md", tone, className)}>
      <Icon className="size-4" aria-hidden />
    </span>
  );
}

/** Coloured type icon, then name, extension badge and size. */
export function FileTileBody({ name, mime, size }: { name: string; mime: string; size: number }) {
  const ext = fileExtension(name);
  return (
    <>
      <FileTypeIcon name={name} mime={mime} />
      <span className="grid min-w-0 text-left">
        <span className="truncate font-medium group-hover/file:underline">{name}</span>
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          {ext && ext.length <= 6 && (
            <span className="rounded bg-muted px-1 py-px text-[10px] font-semibold tracking-wide uppercase">{ext}</span>
          )}
          {formatBytes(size)}
        </span>
      </span>
    </>
  );
}
