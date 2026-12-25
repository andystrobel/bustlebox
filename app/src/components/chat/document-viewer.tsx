import { useEffect, useState, type CSSProperties } from "react";
import { useTranslation } from "react-i18next";
import { IconDownload as DownloadIcon, IconExternalLink as ExternalLinkIcon, IconLoader2 as LoaderCircleIcon } from "@tabler/icons-react";
import type { AttachmentRef } from "@server/protocol.ts";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Button } from "@/components/ui/button";
import { ResizeHandle, useStoredWidth } from "@/components/resize-handle";
import { fileUrl, openExternal } from "@/lib/api";
import { AgentFileContext, MarkdownText } from "./message-parts";
import { fileExtension, formatBytes } from "./file-tile";

const MARKDOWN = new Set(["md", "markdown"]);
const PLAIN = new Set(["txt", "log", "csv", "tsv", "json", "yaml", "yml", "toml"]);
/** Larger files open in the browser instead; the panel is for reading documents. */
const MAX_BYTES = 2 * 1024 * 1024;

/** A document for the panel: an attachment, or a file an agent names in the chat (read live). */
export interface ViewerDoc {
  name: string;
  url: string;
  /** Known for attachments; for live files it comes with the response. */
  size?: number;
  /** Changes when the content may have changed: the panel loads it again. */
  key: string;
}

export function attachmentDoc(file: AttachmentRef): ViewerDoc {
  return { name: file.name, url: fileUrl(file), size: file.size, key: file.sha256 };
}

/** Documents shown inside the app: Markdown rendered, plain text as is. */
export function opensInApp(file: { name: string; size?: number }): boolean {
  const ext = fileExtension(file.name);
  return (MARKDOWN.has(ext) || PLAIN.has(ext)) && (file.size ?? 0) <= MAX_BYTES;
}

type Loaded = { key: string; text: string; size: number } | { key: string; error: string };

/** A side panel that shows a document (an agent's draft, plan, research) next to the chat. */
export function DocumentViewer({ file, onClose }: { file: ViewerDoc | null; onClose: () => void }) {
  const { t } = useTranslation();
  const [width, setWidth, resetWidth] = useStoredWidth("bustlebox.documentWidth", 680, 360, 1400);
  const [state, setState] = useState<Loaded | null>(null);

  useEffect(() => {
    if (!file) return;
    let cancelled = false;
    setState(null);
    const key = file.key;
    fetch(file.url)
      .then(async (res) => {
        if (res.ok) return res.text();
        if (res.status === 404) throw new Error(t("chat.fileNotFound"));
        if (res.status === 409) throw new Error(t("chat.fileHostOffline"));
        const body = (await res.json().catch(() => ({}))) as { error?: string };
        throw new Error(t("chat.documentError", { error: body.error ?? res.status }));
      })
      .then((text) => !cancelled && setState({ key, text, size: new TextEncoder().encode(text).length }))
      .catch((error) => !cancelled && setState({ key, error: (error as Error).message }));
    return () => {
      cancelled = true;
    };
  }, [file?.key]);

  const markdown = !!file && MARKDOWN.has(fileExtension(file.name));
  const current = state && file && state.key === file.key ? state : null;
  const size = file?.size ?? (current && "size" in current ? current.size : undefined);
  const download = (url: string) => `${url}${url.includes("?") ? "&" : "?"}download=1`;
  return (
    <Sheet open={!!file} onOpenChange={(open) => !open && onClose()}>
      <SheetContent
        side="right"
        // Phone: full screen; desktop: the stored width, resizable.
        className="gap-0 p-0 data-[side=right]:w-screen data-[side=right]:max-w-none max-md:pt-[env(safe-area-inset-top)] md:data-[side=right]:w-(--doc-width) md:data-[side=right]:max-w-[92vw]"
        style={{ "--doc-width": `${width}px` } as CSSProperties}
      >
        <ResizeHandle edge="left" width={width} onWidth={setWidth} onReset={resetWidth} label={t("chat.resizePanel")} className="absolute inset-y-0 -left-1 max-md:hidden" />
        {file && (
          <>
            <SheetHeader className="border-b pr-12">
              <SheetTitle className="truncate">{file.name}</SheetTitle>
              <SheetDescription className="flex items-center gap-1">
                <span className="mr-auto">{size !== undefined ? formatBytes(size) : ""}</span>
                <Button variant="ghost" size="xs" onClick={() => void openExternal(file.url).catch(() => undefined)}>
                  <ExternalLinkIcon />
                  {t("chat.openFile")}
                </Button>
                <Button variant="ghost" size="xs" onClick={() => void openExternal(download(file.url)).catch(() => undefined)}>
                  <DownloadIcon />
                  {t("chat.downloadFile")}
                </Button>
              </SheetDescription>
            </SheetHeader>
            <div className="flex-1 overflow-y-auto px-6 py-4 pb-[max(1rem,env(safe-area-inset-bottom))]">
              {!current ? (
                <LoaderCircleIcon className="mx-auto mt-8 size-5 animate-spin text-muted-foreground" />
              ) : "error" in current ? (
                <p className="text-sm text-muted-foreground">{current.error}</p>
              ) : markdown ? (
                // Paths inside a document are relative to it, not to the agent's folder: no links.
                <AgentFileContext.Provider value={null}>
                  <MarkdownText text={current.text} />
                </AgentFileContext.Provider>
              ) : (
                <pre className="font-mono text-xs whitespace-pre-wrap select-text">{current.text}</pre>
              )}
            </div>
          </>
        )}
      </SheetContent>
    </Sheet>
  );
}
