import { createContext, memo, useContext, useState } from "react";
import { useTranslation } from "react-i18next";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { IconAlertTriangle as AlertTriangleIcon, IconCheck as CheckIcon, IconChevronRight as ChevronRightIcon, IconCopy as CopyIcon, IconLoader as LoaderIcon, IconShieldQuestion as ShieldQuestionIcon, IconTool as WrenchIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { MODEL_UNAVAILABLE, type MessagePart } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { api, openExternal } from "@/lib/api";
import { openProject, useStore } from "@/lib/store";
import { parseProjectLink } from "@/lib/links";
import { cn } from "@/lib/utils";

type HastNode = { type: string; value?: string; tagName?: string; properties?: Record<string, unknown>; children?: HastNode[] };

/** Rehype plugin: @Name mentions become chips, bustlebox:// project links become links (not inside code). */
function rehypeMentions(names: string[]) {
  return () => (tree: HastNode) => {
    const escaped = [...names].sort((a, b) => b.length - a.length).map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
    const mention = escaped.length ? `@(?:${escaped.join("|")})(?![\\p{L}\\p{N}_])|` : "";
    const pattern = new RegExp(`(${mention}bustlebox:\\/\\/(?:project|topic)\\/[\\w-]+(?:\\?message=[\\w-]+)?)`, "giu");
    const visit = (node: HastNode) => {
      if (!node.children || node.tagName === "code" || node.tagName === "pre" || node.tagName === "a") return;
      node.children = node.children.flatMap((child) => {
        if (child.type !== "text" || !(child.value?.includes("@") || child.value?.includes("bustlebox://"))) {
          visit(child);
          return [child];
        }
        return child.value.split(pattern).map((piece, i): HastNode =>
          i % 2 === 1
            ? piece.startsWith("bustlebox://")
              ? { type: "element", tagName: "a", properties: { href: piece }, children: [{ type: "text", value: piece }] }
              : { type: "element", tagName: "span", properties: { className: ["mention-chip", "mx-0.5", "px-1.5"] }, children: [{ type: "text", value: piece }] }
            : { type: "text", value: piece },
        );
      });
    };
    visit(tree);
  };
}

/**
 * Set around an agent's answer: file paths it names (`projects/x/research/y.md`, absolute paths)
 * become links that open the current file. null = plain text (memory, documents, summaries).
 */
export const AgentFileContext = createContext<((path: string) => void) | null>(null);

const FILE_EXTENSIONS = "md|markdown|txt|log|csv|tsv|json|ya?ml|toml|pdf|png|jpe?g|gif|webp|svg|html?";
/** A single path to a file (no URL, no spaces at the ends, no line break). */
const FILE_PATH = new RegExp(`^(?!\\w+:)(?:/|\\./)?[^\\s/][^\\n]*?\\.(?:${FILE_EXTENSIONS})$`, "i");

/** The path an inline code or link names, if it is one; "~" paths are not resolvable on the hub. */
export function filePath(text: string): string | null {
  let value = text.trim();
  try {
    value = decodeURI(value);
  } catch {
    // Not URL-encoded: use as is.
  }
  value = value.replace(/^\.\//, "");
  if (!FILE_PATH.test(value) || value.length > 500 || value.startsWith("~")) return null;
  return value;
}

export function FileLink({ path, open, children }: { path: string; open: (path: string) => void; children: React.ReactNode }) {
  const { t } = useTranslation();
  return (
    <button type="button" className="file-link" title={t("chat.openPath", { path })} onClick={() => open(path)}>
      {children}
    </button>
  );
}

export const MarkdownText = memo(function MarkdownText({ text, mentionNames = [] }: { text: string; mentionNames?: string[] }) {
  const openFile = useContext(AgentFileContext);
  return (
    <div className="prose-chat select-text">
      <Markdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeMentions(mentionNames)]}
        components={{
          a: ({ href, children }) =>
            href?.startsWith("bustlebox://") ? (
              <ProjectChip link={href} />
            ) : openFile && href && filePath(href) ? (
              <FileLink path={filePath(href)!} open={openFile}>
                {children}
              </FileLink>
            ) : (
            <a
              href={href}
              onClick={(event) => {
                event.preventDefault();
                if (href) void openExternal(href).catch(() => undefined);
              }}
            >
              {children}
            </a>
            ),
          pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
          // Inline code that names a file opens it (code blocks end with a line break).
          code: ({ children, className }) => {
            const value = typeof children === "string" ? children : null;
            const path = openFile && value && !className && !value.includes("\n") ? filePath(value) : null;
            return path ? (
              <FileLink path={path} open={openFile!}>
                <code>{children}</code>
              </FileLink>
            ) : (
              <code className={className}>{children}</code>
            );
          },
          // Wide tables scroll sideways inside the message instead of widening it.
          table: ({ children }) => (
            <div className="table-scroll">
              <table>{children}</table>
            </div>
          ),
        }}
      >
        {text}
      </Markdown>
    </div>
  );
});

function CodeBlock({ children }: { children: React.ReactNode }) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  return (
    <div className="group/code relative">
      <pre>{children}</pre>
      <Button
        variant="ghost"
        size="icon-xs"
        className="absolute top-1.5 right-1.5 opacity-0 transition-opacity group-hover/code:opacity-100"
        title={t("chat.copy")}
        onClick={(event) => {
          const text = (event.currentTarget.parentElement?.querySelector("pre") as HTMLElement | null)?.innerText ?? "";
          void navigator.clipboard.writeText(text).then(() => {
            setCopied(true);
            setTimeout(() => setCopied(false), 1200);
          });
        }}
      >
        {copied ? <CheckIcon /> : <CopyIcon />}
      </Button>
    </div>
  );
}

/** A bustlebox:// link shown as a chip with the project's title; click opens it. */
export function ProjectChip({ link }: { link: string }) {
  const { t } = useTranslation();
  const ref = parseProjectLink(link);
  const project = useStore((s) => (ref ? s.projects.find((x) => x.id === ref.projectId) : undefined));
  const owner = useStore((s) => (project ? s.agents.find((a) => a.id === project.agentId) : undefined));
  const label = project ? (project.kind === "general" ? `${owner?.name ?? ""} · ${t("project.general")}` : project.title) : t("knowledge.deletedProject");
  return (
    <button
      type="button"
      disabled={!project}
      title={link}
      onClick={() => ref && openProject(ref.projectId, ref.messageId)}
      className="project-chip mx-0.5 inline-flex max-w-64 items-center gap-1 px-1.5 align-baseline text-[0.92em] font-medium hover:bg-accent disabled:line-through disabled:opacity-60"
    >
      <span aria-hidden>#</span>
      <span className="truncate">{label}</span>
      {ref?.messageId && <span className="text-muted-foreground">›</span>}
    </button>
  );
}

/** Asks once per folder whether its project configuration may load (concept 3.17). */
export function TrustCard({ part }: { part: Extract<MessagePart, { type: "trust" }> }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const pending = part.status === "pending";
  const decide = async (decision: "allow" | "deny") => {
    setBusy(true);
    try {
      await api.decide(part.id, decision);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className={cn("grid gap-2 rounded-lg border p-3 text-sm", pending ? "border-amber-500/40 bg-amber-500/5" : "bg-muted/30 text-muted-foreground")}>
      <div className="flex items-center gap-2">
        <ShieldQuestionIcon className={cn("size-4", pending && "text-amber-600")} />
        <span className="font-medium">{t("trust.title")}</span>
        {!pending && <span className="ml-auto text-xs">{part.status === "trusted" ? t("trust.trusted") : t("trust.untrusted")}</span>}
      </div>
      {pending && <p className="text-xs">{t("trust.body", { folder: part.folder })}</p>}
      <p className="font-mono text-xs">
        {t("trust.found")}: {part.found.join(", ")}
      </p>
      {pending && (
        <div className="flex gap-2">
          <Button size="sm" disabled={busy} onClick={() => void decide("allow")}>
            {t("trust.trust")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("deny")}>
            {t("trust.rulesOnly")}
          </Button>
        </div>
      )}
    </div>
  );
}

type ToolPart = Extract<MessagePart, { type: "tool" }>;
type ApprovalPart = Extract<MessagePart, { type: "approval" }>;

/** Consecutive tool calls, collapsed by default (concept 3.7). */
export function ToolGroup({ tools }: { tools: ToolPart[] }) {
  const { t } = useTranslation();
  const running = tools.some((tool) => tool.status === "running");
  const failed = tools.filter((tool) => tool.status === "error").length;
  return (
    <Collapsible className="max-w-full min-w-0 overflow-hidden rounded-lg border bg-muted/30 text-xs">
      <CollapsibleTrigger className="group/tools flex w-full items-center gap-2 px-3 py-1.5 text-left text-muted-foreground hover:text-foreground">
        <ChevronRightIcon className="size-3.5 transition-transform group-data-[panel-open]/tools:rotate-90" />
        {running ? <LoaderIcon className="size-3.5 animate-spin" /> : <WrenchIcon className="size-3.5" />}
        <span className="shrink-0 whitespace-nowrap">{t("chat.toolCalls", { count: tools.length })}</span>
        {running && <span className="min-w-0 truncate opacity-70">· {tools.at(-1)?.summary}</span>}
        {failed > 0 && !running && <span className="text-destructive">· {failed} ✕</span>}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <ul className="grid gap-1 border-t px-3 py-2">
          {tools.map((tool) => (
            <ToolItem key={tool.id} tool={tool} />
          ))}
        </ul>
      </CollapsibleContent>
    </Collapsible>
  );
}

function ToolItem({ tool }: { tool: ToolPart }) {
  const [open, setOpen] = useState(false);
  return (
    <li className="min-w-0">
      <button
        type="button"
        className="flex w-full min-w-0 items-center gap-2 text-left"
        onClick={() => setOpen((o) => !o)}
        disabled={!tool.output}
      >
        {tool.status === "running" ? (
          <LoaderIcon className="size-3 shrink-0 animate-spin text-muted-foreground" />
        ) : tool.status === "error" ? (
          <XIcon className="size-3 shrink-0 text-destructive" />
        ) : (
          <CheckIcon className="size-3 shrink-0 text-emerald-600" />
        )}
        <span className="shrink-0 font-medium">{tool.name}</span>
        <span className="min-w-0 truncate font-mono text-muted-foreground">{tool.summary}</span>
      </button>
      {open && tool.output && (
        <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap">
          {tool.output}
        </pre>
      )}
    </li>
  );
}

export function ApprovalCard({ part }: { part: ApprovalPart }) {
  const { t } = useTranslation();
  const [busy, setBusy] = useState(false);
  const decide = async (decision: "allow" | "deny" | "always") => {
    setBusy(true);
    try {
      await api.decide(part.id, decision);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  const pending = part.status === "pending";
  return (
    <div
      className={cn(
        "grid max-w-full min-w-0 grid-cols-[minmax(0,1fr)] gap-2 overflow-hidden rounded-lg border p-3 text-sm",
        pending ? "border-sky-500/40 bg-sky-500/5" : "bg-muted/30 text-muted-foreground",
      )}
    >
      <div className="flex min-w-0 items-center gap-2">
        <ShieldQuestionIcon className={cn("size-4 shrink-0", pending && "text-sky-600")} />
        <span className="shrink-0 font-medium whitespace-nowrap">{t("chat.approval")}</span>
        <span className="min-w-0 truncate font-mono text-xs">{part.tool}</span>
        {!pending && (
          <span className="ml-auto shrink-0 text-xs whitespace-nowrap">
            {part.status === "allowed" ? t("chat.allowed") : part.status === "denied" ? t("chat.denied") : t("chat.expired")}
          </span>
        )}
      </div>
      {part.summary && <code className="block truncate rounded bg-muted px-2 py-1 font-mono text-xs">{part.summary}</code>}
      {part.detail && (
        <Collapsible>
          <CollapsibleTrigger className="text-xs text-muted-foreground underline-offset-2 hover:underline">
            {t("chat.details")}
          </CollapsibleTrigger>
          <CollapsibleContent>
            <pre className="mt-1 max-h-60 overflow-auto rounded bg-muted p-2 font-mono text-[11px] whitespace-pre-wrap">
              {part.detail}
            </pre>
          </CollapsibleContent>
        </Collapsible>
      )}
      {pending && (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" disabled={busy} onClick={() => void decide("allow")}>
            {t("chat.allow")}
          </Button>
          <Button
            size="sm"
            variant="secondary"
            disabled={busy}
            title={part.rememberAs ? t("chat.allowAlwaysHint", { tool: part.rememberAs }) : undefined}
            onClick={() => void decide("always")}
          >
            {part.rememberAs ? t("chat.allowAlways") : t("chat.allowSession")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void decide("deny")}>
            {t("chat.deny")}
          </Button>
        </div>
      )}
    </div>
  );
}

export function ErrorPart({ text }: { text: string }) {
  const { t } = useTranslation();
  if (text === "interrupted") return <p className="text-xs text-muted-foreground italic">{t("chat.interrupted")}</p>;
  if (text.startsWith(MODEL_UNAVAILABLE)) {
    return (
      <p className="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
        <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
        <span>{t("chat.modelUnavailable", { model: text.slice(MODEL_UNAVAILABLE.length) })}</span>
      </p>
    );
  }
  return (
    <p className="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/5 px-3 py-2 text-xs text-destructive">
      <AlertTriangleIcon className="mt-0.5 size-3.5 shrink-0" />
      <span className="break-all">{t("chat.error", { text })}</span>
    </p>
  );
}

/** Groups consecutive tool parts so they render as one collapsed block. */
export function groupParts(parts: MessagePart[]): Array<MessagePart | { type: "tools"; tools: ToolPart[] }> {
  const out: Array<MessagePart | { type: "tools"; tools: ToolPart[] }> = [];
  for (const part of parts) {
    const last = out.at(-1);
    if (part.type === "tool") {
      if (last && last.type === "tools") last.tools.push(part);
      else out.push({ type: "tools", tools: [part] });
    } else {
      out.push(part);
    }
  }
  return out;
}
