import { useIsMobile } from "@/hooks/use-mobile";
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowUp as ArrowUpIcon, IconAt as AtSignIcon, IconCamera as CameraIcon, IconPhoto as PhotoIcon, IconLoader2 as LoaderCircleIcon, IconMicrophone as MicIcon, IconPaperclip as PaperclipIcon, IconWaveform as AudioLinesIcon, IconQuote as QuoteIcon, IconSquare as SquareIcon, IconAlertTriangle as TriangleAlertIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { callProvider, type Agent, type AttachmentRef, type EffortLevel, type Project } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { SimpleSelect } from "@/components/simple-select";
import { AgentAvatar } from "@/components/agent-avatar";
import { splitMentions } from "./message-list";
import { api, fileUrl, isTauri } from "@/lib/api";
import { MARKDOWN_PROJECT_LINK_PATTERN, PROJECT_LINK_PATTERN, parseProjectLink } from "@/lib/links";
import { getState, openSettings, setQuote, setUnreadMark, startCall, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";
import { Dictation, dictationMode, type DictationState } from "@/lib/dictation";
import { runtimeOf } from "@/lib/format";
import { FileTileBody } from "./file-tile";

/** Upload limits of the hub (server/src/files.ts), in MB. */
const MAX_FILE_MB = 25;
const MAX_VIDEO_MB = 100;

/**
 * Android 14+ answers an image-only file input with the system photo picker,
 * which has no camera. There the attach button offers the camera separately.
 */
const IS_ANDROID = /Android/i.test(navigator.userAgent);

const ALL_EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];

/**
 * Unsent input per project: text, link chips (label → bustlebox:// link) and
 * attachments. Kept per device in localStorage, so a draft survives switching
 * projects and restarting the app (e.g. for an update).
 */
interface Draft {
  text: string;
  links: Map<string, string>;
  attachments: AttachmentRef[];
}
const DRAFTS_KEY = "bustlebox.drafts";
type StoredDraft = { text: string; links: Array<[string, string]>; attachments: AttachmentRef[] };

function loadDrafts(): Map<string, Draft> {
  const drafts = new Map<string, Draft>();
  try {
    const raw = JSON.parse(localStorage.getItem(DRAFTS_KEY) ?? "{}") as Record<string, Partial<StoredDraft>>;
    for (const [id, d] of Object.entries(raw)) {
      if (!d || typeof d.text !== "string") continue;
      drafts.set(id, {
        text: d.text,
        links: new Map(Array.isArray(d.links) ? d.links : []),
        attachments: Array.isArray(d.attachments) ? d.attachments : [],
      });
    }
  } catch {
    // Unreadable entry: start without drafts.
  }
  return drafts;
}

const DRAFTS = loadDrafts();

function saveDraft(projectId: string, draft: Draft): void {
  if (!draft.text && draft.attachments.length === 0) DRAFTS.delete(projectId);
  else DRAFTS.set(projectId, draft);
  const stored: Record<string, StoredDraft> = {};
  for (const [id, d] of DRAFTS) stored[id] = { text: d.text, links: [...d.links], attachments: d.attachments };
  try {
    localStorage.setItem(DRAFTS_KEY, JSON.stringify(stored));
  } catch {
    // Storage full or blocked: the draft still lives in memory until the app closes.
  }
}

/**
 * Readable stand-in for a pasted project link. The textarea holds this label and
 * the backdrop draws it as a chip; on send it becomes the link again.
 */
function linkLabel(link: string, generalName: string, deletedName: string): string {
  const ref = parseProjectLink(link);
  const { projects, agents } = getState();
  const project = ref ? projects.find((x) => x.id === ref.projectId) : undefined;
  const owner = project ? agents.find((a) => a.id === project.agentId) : undefined;
  const name = project ? (project.kind === "general" ? `${owner?.name ?? ""} · ${generalName}` : project.title) : deletedName;
  return `# ${name.replace(/\s+/g, " ").trim()}${ref?.messageId ? " ›" : ""}`;
}

/** Splits text into plain pieces and link chips (longest labels first). */
function splitLinks(text: string, links: Map<string, string>): Array<{ text: string; link: boolean }> {
  if (links.size === 0) return [{ text, link: false }];
  const labels = [...links.keys()]
    .sort((a, b) => b.length - a.length)
    .map((l) => l.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(${labels.join("|")})`, "g");
  return text.split(pattern).map((piece, i) => ({ text: piece, link: i % 2 === 1 }));
}

/** Touch screens (phone, tablet): no automatic keyboard. */
const TOUCH = window.matchMedia("(pointer: coarse)").matches;

/**
 * One instance per project (keyed by its id in AgentView): switching projects
 * mounts a fresh composer with that project's draft, so text typed for one
 * project can never be sent to another.
 */
/** Model and effort pickers look like the ghost buttons next to them (attach, mention): no frame, grey on hover. */
const COMPOSER_SELECT =
  "border-transparent bg-transparent shadow-none hover:bg-muted hover:text-foreground aria-expanded:bg-muted aria-expanded:text-foreground data-popup-open:bg-muted data-popup-open:text-foreground dark:bg-transparent dark:hover:bg-muted/50";

export function Composer({ project, agent }: { project: Project; agent: Agent }) {
  const narrow = useIsMobile();
  const { t } = useTranslation();
  const runtime = useStore((s) => runtimeOf(agent, s.server));
  const allAgents = useStore((s) => s.agents);
  // @-picker: other agents only; the project owner answers anyway.
  const others = allAgents.filter((a) => a.id !== agent.id);
  const [mention, setMention] = useState<{ start: number; query: string } | null>(null);
  const [mentionIndex, setMentionIndex] = useState(0);
  const candidates = mention
    ? others.filter((a) => a.name.toLowerCase().startsWith(mention.query.toLowerCase()))
    : [];
  const quote = useStore((s) => s.quotes[project.id] ?? null);
  const profileName = useStore((s) => s.profile.name);
  const [text, setText] = useState(() => DRAFTS.get(project.id)?.text ?? "");
  const [links, setLinks] = useState<Map<string, string>>(() => DRAFTS.get(project.id)?.links ?? new Map());
  const [attachments, setAttachments] = useState<AttachmentRef[]>(() => DRAFTS.get(project.id)?.attachments ?? []);
  const [uploading, setUploading] = useState(0);
  const [dragging, setDragging] = useState(false);
  const textarea = useRef<HTMLTextAreaElement>(null);
  const callsOn = useStore((s) => s.server?.voice?.enabled ?? false);
  /** Text before the running dictation; live text is put after it. */
  const dictationBase = useRef<string | null>(null);
  const latestText = useRef(text);
  latestText.current = text;
  /** Caret position to restore right after the next text update. */
  const pendingCaret = useRef<number | null>(null);
  const backdrop = useRef<HTMLDivElement>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const cameraInput = useRef<HTMLInputElement>(null);
  /** False once the user switched to another project; late uploads then go to the stored draft. */
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  const busy = project.activity !== "idle" && project.activity !== "error";
  const archived = project.status === "archived";

  useEffect(() => {
    // On touch devices the keyboard would cover half the project: only focus with a mouse.
    if (!TOUCH) textarea.current?.focus();
  }, []);

  // Every change is the project's draft right away.
  useEffect(() => {
    saveDraft(project.id, { text, links, attachments });
  }, [text, links, attachments, project.id]);

  // Quoting a message puts the caret in the composer right away.
  useEffect(() => {
    if (quote) textarea.current?.focus();
  }, [quote?.id]);

  /**
   * Keeps the chip backdrop congruent with the textarea. Once the text is longer than
   * the field, the textarea gets a scrollbar and its lines get narrower; without the
   * same inset on the right the backdrop wraps differently and the caret drifts away
   * from the visible text.
   */
  const syncBackdrop = () => {
    const el = textarea.current;
    const bd = backdrop.current;
    if (!el || !bd) return;
    const style = getComputedStyle(el);
    const borders = parseFloat(style.borderLeftWidth) + parseFloat(style.borderRightWidth);
    const scrollbar = Math.max(0, el.offsetWidth - el.clientWidth - borders);
    bd.style.right = `${scrollbar}px`;
    bd.scrollTop = el.scrollTop;
  };

  // Layout effect: height, inset and scroll position are right before the next paint.
  useLayoutEffect(() => {
    const el = textarea.current;
    if (el) {
      el.style.height = "auto";
      el.style.height = `${Math.min(el.scrollHeight, 280)}px`;
    }
    syncBackdrop();
  }, [text, links, project.id]);

  // Window or sidebar resized: the scrollbar can appear or vanish without a text change.
  useEffect(() => {
    const el = textarea.current;
    if (!el) return;
    const observer = new ResizeObserver(() => syncBackdrop());
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // Esc stops the running turn (concept 3.16).
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === "Escape" && busy && !document.querySelector("[role=dialog]")) {
        void api.stop(project.id);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, project.id]);

  const upload = async (files: File[]) => {
    for (const file of files) {
      // Same limits as the hub: checked here so a large video fails at once, not after the upload.
      const video = file.type.startsWith("video/");
      if (file.size > (video ? MAX_VIDEO_MB : MAX_FILE_MB) * 1024 * 1024) {
        toast.error(t(video ? "chat.videoTooLarge" : "chat.fileTooLarge", { name: file.name, max: video ? MAX_VIDEO_MB : MAX_FILE_MB }));
        continue;
      }
      setUploading((n) => n + 1);
      try {
        const ref = await api.upload(file);
        const add = (list: AttachmentRef[]) => (list.some((a) => a.sha256 === ref.sha256) ? list : [...list, ref]);
        if (mounted.current) setAttachments(add);
        else {
          const stored = DRAFTS.get(project.id) ?? { text: "", links: new Map<string, string>(), attachments: [] };
          saveDraft(project.id, { ...stored, attachments: add(stored.attachments) });
        }
      } catch (error) {
        toast.error(t("chat.uploadFailed", { error: (error as Error).message }));
      } finally {
        setUploading((n) => n - 1);
      }
    }
  };

  const send = async (options: { interrupt?: boolean } = {}) => {
    const draft = text.trim();
    if ((!draft && attachments.length === 0) || uploading > 0 || archived) return;
    const draftLinks = links;
    const body = splitLinks(draft, draftLinks)
      .map((piece) => (piece.link ? (draftLinks.get(piece.text) ?? piece.text) : piece.text))
      .join("");
    const quoted = quote;
    const payload = { text: body, attachments, ...(model ? { model } : {}), ...(quoted ? { quote: quoted.id } : {}), ...options };
    setText("");
    setLinks(new Map());
    setAttachments([]);
    setQuote(project.id, null);
    // Answering means the new messages were read: the blue line goes away.
    setUnreadMark(project.id, null);
    saveDraft(project.id, { text: "", links: new Map(), attachments: [] });
    try {
      await api.send(project.id, payload);
    } catch (error) {
      // Give the text back so nothing typed is lost, also if the user switched projects meanwhile.
      saveDraft(project.id, { text: draft, links: draftLinks, attachments: payload.attachments });
      setText(draft);
      setLinks(draftLinks);
      setAttachments(payload.attachments);
      setQuote(project.id, quoted);
      toast.error(t("chat.sendFailed", { error: (error as Error).message }));
    }
  };

  const detectMention = (value: string, caret: number) => {
    const match = value.slice(0, caret).match(/(^|\s)@([^\s@]*)$/u);
    if (match) {
      setMention({ start: caret - match[2]!.length - 1, query: match[2]! });
      setMentionIndex(0);
    } else {
      setMention(null);
    }
  };

  const insertMention = (name: string) => {
    if (!mention) return;
    const el = textarea.current;
    const caret = el?.selectionStart ?? text.length;
    const next = `${text.slice(0, mention.start)}@${name} ${text.slice(caret)}`;
    const position = mention.start + name.length + 2;
    pendingCaret.current = position;
    setText(next);
    setMention(null);
  };

  const openMentionPicker = () => {
    const el = textarea.current;
    const caret = el?.selectionStart ?? text.length;
    const needsSpace = caret > 0 && !/\s/.test(text[caret - 1] ?? "");
    const next = `${text.slice(0, caret)}${needsSpace ? " " : ""}@${text.slice(caret)}`;
    const position = caret + (needsSpace ? 2 : 1);
    pendingCaret.current = position;
    setText(next);
    setMention({ start: position - 1, query: "" });
    setMentionIndex(0);
  };

  // Synchronous, so fast typing right after inserting cannot land elsewhere.
  useLayoutEffect(() => {
    const position = pendingCaret.current;
    if (position === null) return;
    pendingCaret.current = null;
    textarea.current?.focus();
    textarea.current?.setSelectionRange(position, position);
  }, [text]);

  const onKeyDown = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (mention && candidates.length > 0) {
      if (event.key === "ArrowDown" || event.key === "ArrowUp") {
        event.preventDefault();
        const step = event.key === "ArrowDown" ? 1 : -1;
        setMentionIndex((i) => (i + step + candidates.length) % candidates.length);
        return;
      }
      if (event.key === "Enter" || event.key === "Tab") {
        event.preventDefault();
        insertMention(candidates[mentionIndex]!.name);
        return;
      }
    }
    // Backspace right after a chip (@Name or project link) removes the whole chip,
    // even while the @-picker is open for the name just completed.
    if (event.key === "Backspace") {
      const el = event.currentTarget;
      if (el.selectionStart === el.selectionEnd) {
        const caret = el.selectionStart;
        const before = text.slice(0, caret);
        const chip = [...links.keys()].find((label) => before.endsWith(label));
        if (chip) {
          event.preventDefault();
          const start = caret - chip.length;
          pendingCaret.current = start;
          setText(text.slice(0, start) + text.slice(caret));
          return;
        }
        const hit = [...allAgents]
          .sort((a, b) => b.name.length - a.name.length)
          .find((a) => {
            const tag = `@${a.name.toLowerCase()}`;
            const lower = before.toLowerCase();
            // Only a complete tag at a word start, not "mail@Testy…" or "@Testyx".
            return lower.endsWith(tag) && (lower.length === tag.length || /\s/.test(lower[lower.length - tag.length - 1]!));
          });
        if (hit) {
          event.preventDefault();
          const start = caret - hit.name.length - 1;
          pendingCaret.current = start;
          setText(text.slice(0, start) + text.slice(caret));
          setMention(null);
          return;
        }
      }
    }
    if (!mention && quote && event.key === "Escape") {
      event.preventDefault();
      setQuote(project.id, null);
      return;
    }
    if (mention && event.key === "Escape") {
      event.preventDefault();
      setMention(null);
      return;
    }
    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
      event.preventDefault();
      void send();
    }
  };

  const onPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const files = [...event.clipboardData.files];
    if (files.length) {
      event.preventDefault();
      void upload(files);
      return;
    }
    // Project links turn into chips right away instead of after sending.
    const pasted = event.clipboardData.getData("text/plain");
    if (!pasted || !new RegExp(PROJECT_LINK_PATTERN.source).test(pasted)) return;
    event.preventDefault();
    const nextLinks = new Map(links);
    // A copied link arrives as Markdown `[title](link)`: the whole thing becomes the chip.
    const replaced = pasted.replace(new RegExp(MARKDOWN_PROJECT_LINK_PATTERN.source, "g"), (_match, wrapped?: string, bare?: string) => {
      const link = (wrapped ?? bare)!;
      const base = linkLabel(link, t("project.general"), t("knowledge.deletedProject"));
      // Same label for a different link (e.g. two messages of one project): number it.
      let label = base;
      for (let n = 2; nextLinks.has(label) && nextLinks.get(label) !== link; n++) label = `${base} ${n}`;
      nextLinks.set(label, link);
      return label;
    });
    const el = event.currentTarget;
    const start = el.selectionStart ?? text.length;
    const end = el.selectionEnd ?? start;
    const needsSpace = end >= text.length || !/\s/.test(text[end] ?? "");
    const insert = needsSpace && !/\s$/.test(replaced) ? `${replaced} ` : replaced;
    pendingCaret.current = start + insert.length;
    setLinks(nextLinks);
    setText(text.slice(0, start) + insert + text.slice(end));
    setMention(null);
  };

  const onDrop = (event: React.DragEvent) => {
    event.preventDefault();
    setDragging(false);
    const files = [...event.dataTransfer.files];
    if (files.length) void upload(files);
  };

  // The default option names what it means: the agent's model, or the CLI's own default.
  const agentModelLabel = agent.model ? (runtime?.models.find((m) => m.id === agent.model)?.label ?? agent.model) : t("chat.cliDefault");
  const modelOptions = [
    // Always named "(Agent-Default)": what the agent uses unless this project chooses otherwise.
    { value: null, label: t("chat.modelIsDefault", { value: agentModelLabel }) },
    ...(runtime?.models ?? []).map((m) => ({ value: m.id, label: m.label })),
  ];
  // A model the runtime no longer offers falls back to the agent's default.
  const model = modelOptions.some((o) => o.value === project.model) ? project.model : null;
  // Thinking effort, also per project: the levels the effective model supports.
  const effectiveModel = runtime?.models.find((m) => m.id === (model ?? agent.model));
  const efforts: EffortLevel[] = effectiveModel ? effectiveModel.efforts : model || agent.model ? [] : ALL_EFFORTS;
  const effort = project.effort && efforts.includes(project.effort) ? project.effort : null;
  // As in the agent's settings ("Standard" when it set nothing), always marked "(Agent-Default)".
  const agentEffortLabel = agent.effort ? t(`agent.effort_${agent.effort}`) : t("agent.effortDefault");
  const effortOptions = [
    { value: null, label: t("chat.effortLevel", { level: t("chat.isDefault", { value: agentEffortLabel }) }) },
    ...efforts.map((e) => ({ value: e, label: t("chat.effortLevel", { level: t(`agent.effort_${e}`) }) })),
  ];
  // The closed field shows only the level ("Hoch (Standard)"), the menu says what it is.
  // On the phone the closed fields show only the value, without "(Agent-Default)".
  const modelValue = (value: string | null) =>
    value ? (runtime?.models.find((m) => m.id === value)?.label ?? value) : narrow ? agentModelLabel : modelOptions[0]!.label;
  const effortValue = (value: string | null) =>
    narrow ? (value ? t(`agent.effort_${value}`) : agentEffortLabel) :
    value ? t(`agent.effort_${value}`) : t("chat.isDefault", { value: agentEffortLabel });

  return (
    <div className="relative mx-auto w-full max-w-3xl px-6 pb-5 max-md:px-3" data-composer-dock>
      {mention && (
        <div
          role="listbox"
          aria-label={t("chat.mentionHint")}
          className="absolute bottom-full left-6 z-20 mb-2 w-64 overflow-hidden rounded-2xl border bg-popover p-1.5 text-sm text-popover-foreground shadow-lg"
        >
          {candidates.length === 0 ? (
            <p className="px-3 py-2 text-xs text-muted-foreground">{t("chat.noOtherAgents")}</p>
          ) : (
            candidates.map((candidate, index) => (
              <button
                key={candidate.id}
                type="button"
                role="option"
                aria-selected={index === mentionIndex}
                className={cn(
                  "flex w-full items-center gap-2.5 rounded-xl px-3 py-2 text-left max-md:py-3 max-md:text-[15px]",
                  index === mentionIndex && "bg-accent text-accent-foreground",
                )}
                onMouseEnter={() => setMentionIndex(index)}
                onMouseDown={(e) => {
                  e.preventDefault();
                  insertMention(candidate.name);
                }}
              >
                <AgentAvatar agent={candidate} className="size-5 text-[10px]" />
                <span className="truncate">{candidate.name}</span>
                <span className="ml-auto text-xs text-muted-foreground">{{ claude: "Claude", codex: "Codex", gemini: "Gemini" }[candidate.runtime]}</span>
              </button>
            ))
          )}
        </div>
      )}
      <div
        className={cn(
          "rounded-2xl border bg-background transition-colors",
          dragging && "border-sky-500 bg-sky-500/5",
        )}
        onDragOver={(e) => {
          if (!e.dataTransfer.types.includes("Files")) return;
          e.preventDefault();
          e.dataTransfer.dropEffect = "copy";
          setDragging(true);
        }}
        // Moving over a child (text field, chips) fires dragleave on the wrapper: only leaving it counts.
        onDragLeave={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false);
        }}
        onDrop={onDrop}
      >
        {quote && (
          <div className="flex items-start gap-2 border-b px-3 py-2">
            <QuoteIcon className="mt-0.5 size-3.5 shrink-0 text-muted-foreground" />
            <div className="min-w-0 flex-1 text-xs">
              <span className="font-medium">
                {t("chat.quoting", {
                  name:
                    quote.role === "user"
                      ? (profileName ?? t("chat.you"))
                      : (allAgents.find((a) => a.id === quote.agentId)?.name ?? "?"),
                })}
              </span>
              <p className="line-clamp-2 text-muted-foreground">
                {quote.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim() || "…"}
              </p>
            </div>
            <Button variant="ghost" size="icon-xs" title={t("chat.removeQuote")} onClick={() => setQuote(project.id, null)}>
              <XIcon />
            </Button>
          </div>
        )}
        {attachments.length > 0 && (
          <div className="flex flex-wrap gap-2 px-3 pt-3">
            {attachments.map((a) => (
              <div key={a.sha256} className="group/att relative">
                {a.mime.startsWith("image/") ? (
                  <img src={fileUrl(a)} alt={a.name} className="size-16 rounded-lg border object-cover" />
                ) : (
                  <div title={a.name} className="flex h-16 max-w-64 items-center gap-2.5 rounded-lg border bg-muted/30 px-2.5 text-sm">
                    <FileTileBody name={a.name} mime={a.mime} size={a.size} />
                  </div>
                )}
                <button
                  type="button"
                  title={t("chat.removeAttachment")}
                  aria-label={t("chat.removeAttachment")}
                  // Touch screens have no hover: show the button there all the time, slightly
                  // larger, with an invisible hit area around it that a finger can actually hit.
                  className="absolute -top-1.5 -right-1.5 rounded-full border bg-background p-0.5 opacity-0 shadow group-hover/att:opacity-100 focus:opacity-100 [@media(hover:none)]:opacity-100 pointer-coarse:-top-2 pointer-coarse:-right-2 pointer-coarse:p-1 pointer-coarse:after:absolute pointer-coarse:after:-inset-2 pointer-coarse:after:content-['']"
                  onClick={() => setAttachments((list) => list.filter((x) => x.sha256 !== a.sha256))}
                >
                  <XIcon className="size-3 pointer-coarse:size-3.5" />
                </button>
              </div>
            ))}
          </div>
        )}
        <div className="relative">
          {/* Renders the text with @Name tags as chips; the textarea above it is see-through. */}
          <div
            ref={backdrop}
            aria-hidden
            data-composer-backdrop
            className="pointer-events-none absolute inset-0 overflow-hidden px-4 pt-3 pb-1 text-sm leading-6 break-words whitespace-pre-wrap"
          >
            {splitLinks(text, links).map((segment, s) =>
              segment.link ? (
                <span key={`l${s}`} className="project-chip">
                  {segment.text}
                </span>
              ) : (
                splitMentions(segment.text, allAgents).map((piece, i) =>
                  piece.mention ? (
                    <span key={`${s}-${i}`} className="mention-chip">
                      {piece.text}
                    </span>
                  ) : (
                    <span key={`${s}-${i}`}>{piece.text}</span>
                  ),
                )
              ),
            )}
            {"\u200b"}
          </div>
          <textarea
            ref={textarea}
            value={text}
            rows={1}
            disabled={archived}
            onChange={(e) => {
              setText(e.target.value);
              detectMention(e.target.value, e.target.selectionStart ?? e.target.value.length);
            }}
            onClick={(e) => detectMention(text, e.currentTarget.selectionStart ?? text.length)}
            // Close the picker when focus really left (a click on the @ button refocuses the field).
            onBlur={() => setTimeout(() => document.activeElement !== textarea.current && setMention(null), 150)}
            onKeyDown={onKeyDown}
            onPaste={onPaste}
            placeholder={
              archived
                ? t("project.archivedNotice")
                : busy && project.activity !== "offline"
                  ? t("chat.placeholderBusy", { name: agent.name })
                  : t("chat.placeholder", { name: agent.name })
            }
            onScroll={syncBackdrop}
            className="relative block max-h-72 w-full resize-none bg-transparent px-4 pt-3 pb-1 text-sm leading-6 break-words text-transparent caret-foreground outline-none selection:bg-sky-500/30 placeholder:text-muted-foreground"
          />
        </div>
        <div className="flex items-center gap-1.5 px-2 pb-2 max-md:flex-wrap">
          <input
            ref={fileInput}
            type="file"
            multiple
            accept="image/png,image/jpeg,image/gif,image/webp,video/*"
            className="hidden"
            onChange={(e) => {
              void upload([...(e.target.files ?? [])]);
              e.target.value = "";
            }}
          />
          {IS_ANDROID ? (
            <>
              <input
                ref={cameraInput}
                type="file"
                accept="image/*"
                capture="environment"
                className="hidden"
                onChange={(e) => {
                  void upload([...(e.target.files ?? [])]);
                  e.target.value = "";
                }}
              />
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="icon-sm" title={t("chat.attach")} disabled={archived} />}
                >
                  <PaperclipIcon />
                </DropdownMenuTrigger>
                <DropdownMenuContent side="top" align="start">
                  <DropdownMenuItem onClick={() => cameraInput.current?.click()}>
                    <CameraIcon />
                    {t("chat.takePhoto")}
                  </DropdownMenuItem>
                  <DropdownMenuItem onClick={() => fileInput.current?.click()}>
                    <PhotoIcon />
                    {t("chat.choosePhoto")}
                  </DropdownMenuItem>
                </DropdownMenuContent>
              </DropdownMenu>
            </>
          ) : (
            <Button
              variant="ghost"
              size="icon-sm"
              title={t("chat.attach")}
              disabled={archived}
              onClick={() => fileInput.current?.click()}
            >
              <PaperclipIcon />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon-sm"
            title={t("chat.mentionHint")}
            disabled={archived || others.length === 0}
            // Keep the focus in the text field, so the picker does not close right away.
            onMouseDown={(e) => e.preventDefault()}
            onClick={openMentionPicker}
          >
            <AtSignIcon />
          </Button>
          <SimpleSelect
            size="sm"
            ariaLabel={t("chat.model")}
            className={cn("w-auto max-w-64 text-xs text-muted-foreground", COMPOSER_SELECT)}
            value={model}
            onChange={(next) => {
              // Remembered per project until changed back to the default.
              if (next !== project.model) {
                void api.updateProject(project.id, { model: next }).catch((error) =>
                  toast.error(t("errors.generic", { error: (error as Error).message })),
                );
              }
            }}
            options={modelOptions}
            renderValue={modelValue}
          />
          {efforts.length > 0 && (
            <SimpleSelect
              size="sm"
              ariaLabel={t("agent.effort")}
              className={cn("w-auto max-w-48 text-xs text-muted-foreground", COMPOSER_SELECT)}
              value={effort}
              onChange={(next) => {
                if (next !== project.effort) {
                  void api.updateProject(project.id, { effort: next as EffortLevel | null }).catch((error) =>
                    toast.error(t("errors.generic", { error: (error as Error).message })),
                  );
                }
              }}
              options={effortOptions}
              renderValue={effortValue}
            />
          )}
          <div className="ml-auto flex items-center gap-1.5">
            <DictationButton
              project={project}
              disabled={archived}
              onText={(spoken, final) => {
                // The spoken text goes after what is already typed; the user checks and sends.
                if (dictationBase.current === null) dictationBase.current = latestText.current;
                const base = dictationBase.current;
                setText(spoken ? `${base}${base && !/\s$/.test(base) ? " " : ""}${spoken}` : base);
                if (final) dictationBase.current = null;
                if (final) requestAnimationFrame(() => textarea.current?.focus());
              }}
            />
            {busy && (
              <Button variant="outline" size="icon-sm" className="rounded-full" title={t("chat.stop")} onClick={() => void api.stop(project.id)}>
                <SquareIcon className="fill-current" />
              </Button>
            )}
            {/* Like Grok: with nothing typed the primary button starts a call; once there is text it sends. */}
            {callsOn && !text.trim() && attachments.length === 0 ? (
              <CallButton project={project} agent={agent} disabled={archived} />
            ) : (
              <Button
                size="icon-sm"
                className="rounded-full"
                title={t("chat.send")}
                disabled={archived || uploading > 0 || (!text.trim() && attachments.length === 0)}
                onClick={() => void send()}
              >
                <ArrowUpIcon />
              </Button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

/**
 * Dictation (docs/voice.md, "Dictation"): press, speak, press again; the text lands in the
 * input field. Hidden when the device can do neither hub nor browser dictation.
 */
function DictationButton({ project, disabled, onText }: { project: Project; disabled: boolean; onText: (text: string, final: boolean) => void }) {
  const { t, i18n } = useTranslation();
  const voice = useStore((s) => s.server?.voice);
  const [state, setState] = useState<DictationState>("idle");
  const current = useRef<Dictation | null>(null);
  useEffect(() => () => current.current?.cancel(), []);
  const mode = dictationMode(!!voice?.dictation);
  // Off in Settings → Language (an older hub without the switch: on).
  if (!mode || voice?.dictationEnabled === false) return null;
  const toggle = () => {
    if (state === "recording") return current.current?.stop();
    if (state !== "idle") return;
    const dictation = new Dictation(mode, { projectId: project.id, language: i18n.language }, {
      onText,
      onState: setState,
      onError: (code) =>
        toast.error(t(`dictation.error_${code === "mic_denied" && isTauri() ? "mic_denied_app" : code}`, { defaultValue: t(`call.error_${code}`, { defaultValue: t("dictation.error_dictation_failed") }) })),
    });
    current.current = dictation;
    void dictation.start();
  };
  const label = state === "recording" ? t("dictation.stop") : state === "transcribing" ? t("dictation.transcribing") : t("dictation.start");
  return (
    <Button
      variant={state === "recording" ? "destructive" : "secondary"}
      size="icon-sm"
      className={cn("rounded-full", state === "recording" && "animate-pulse")}
      title={label}
      aria-label={label}
      aria-pressed={state === "recording"}
      disabled={disabled || state === "transcribing" || state === "starting"}
      onClick={toggle}
    >
      {state === "transcribing" ? <LoaderCircleIcon className="animate-spin" /> : state === "recording" ? <SquareIcon className="fill-current" /> : <MicIcon />}
    </Button>
  );
}

/**
 * Starts a voice call (docs/voice.md). Hidden when voice mode is off; with voice mode on
 * but no key it shows a warning and leads to Settings → Voice.
 */
function CallButton({ project, agent, disabled }: { project: Project; agent: Agent; disabled: boolean }) {
  const { t } = useTranslation();
  const voice = useStore((s) => s.server?.voice);
  if (!voice?.enabled) return null;
  // The agent's own provider when it has a key, else the default (docs/voice.md, "Provider per agent").
  const provider = callProvider(agent, voice);
  const ready = voice.catalog ? !!voice.keys[voice.catalog[provider].key] : voice.configured;
  return (
    <Button
      size="icon-sm"
      className="relative rounded-full"
      title={ready ? t("call.start", { name: agent.name }) : t("call.needsKey")}
      aria-label={ready ? t("call.start", { name: agent.name }) : t("call.needsKey")}
      disabled={disabled}
      onClick={() => (ready ? startCall(project.id, agent.id) : openSettings("voice"))}
    >
      <AudioLinesIcon />
      {!ready && (
        <span className="absolute -top-0.5 -right-0.5 grid size-3.5 place-items-center rounded-full bg-amber-500 text-white ring-2 ring-background">
          <TriangleAlertIcon className="size-2!" stroke={3} />
        </span>
      )}
    </Button>
  );
}
