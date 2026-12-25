import { useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { IconCopy as CopyIcon, IconLink as LinkIcon, IconMail as MailIcon, IconDots as MoreHorizontalIcon, IconQuote as QuoteIcon, IconMoodPlus as SmilePlusIcon, IconArrowsSplit as SplitIcon, IconTrash as Trash2Icon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { Agent, Message } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { Sheet, SheetContent, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import i18n from "@/i18n";
import { api } from "@/lib/api";
import { copyLink, copyText, messageSnippet, projectLink, projectName } from "@/lib/links";
import { getState, openProject, select, setQuote, setReadHold, setUnreadMark, useStore } from "@/lib/store";
import { cn } from "@/lib/utils";

/** The quick set in the reaction picker. */
export const QUICK_EMOJI = ["👍", "❤️", "😂", "🎉", "👀", "✅", "🙏", "🔥", "🤔", "👎", "🚀", "💯"];

function Hint({ label, children }: { label: string; children: ReactElement }) {
  return (
    <Tooltip>
      <TooltipTrigger render={children} />
      <TooltipContent>{label}</TooltipContent>
    </Tooltip>
  );
}

const fail = () => (error: unknown) => toast.error(i18n.t("errors.generic", { error: (error as Error).message }));

/**
 * Hover toolbar of a message: react, quote, copy link, branch, and a ⋯ menu
 * for mark unread and delete. Stays visible while one of its menus is open.
 */
/** Touch screens have no hover: a long press on a message opens its actions. */
const TOUCH = window.matchMedia("(pointer: coarse)").matches;
const LONG_PRESS_MS = 450;

export function MessageActions({ message }: { message: Message }) {
  const { t } = useTranslation();
  const [menu, setMenu] = useState<"emoji" | "more" | null>(null);
  const [sheet, setSheet] = useState(false);
  const anchor = useRef<HTMLSpanElement>(null);

  // Long press on the message (its row) opens the action sheet; scrolling cancels it.
  useEffect(() => {
    if (!TOUCH) return;
    const row = anchor.current?.parentElement;
    if (!row) return;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let start: { x: number; y: number } | null = null;
    const cancel = () => {
      if (timer) clearTimeout(timer);
      timer = null;
    };
    const down = (e: PointerEvent) => {
      if ((e.target as HTMLElement).closest("button, a, input, textarea")) return;
      start = { x: e.clientX, y: e.clientY };
      timer = setTimeout(() => {
        timer = null;
        navigator.vibrate?.(10);
        setSheet(true);
      }, LONG_PRESS_MS);
    };
    const move = (e: PointerEvent) => {
      if (start && Math.hypot(e.clientX - start.x, e.clientY - start.y) > 8) cancel();
    };
    const menuEvent = (e: Event) => e.preventDefault();
    row.addEventListener("pointerdown", down);
    row.addEventListener("pointermove", move);
    row.addEventListener("pointerup", cancel);
    row.addEventListener("pointercancel", cancel);
    row.addEventListener("contextmenu", menuEvent);
    return () => {
      cancel();
      row.removeEventListener("pointerdown", down);
      row.removeEventListener("pointermove", move);
      row.removeEventListener("pointerup", cancel);
      row.removeEventListener("pointercancel", cancel);
      row.removeEventListener("contextmenu", menuEvent);
    };
  }, []);
  const [confirmDelete, setConfirmDelete] = useState(false);
  // Your own messages and finished agent answers (not one that is still being written).
  const deletable = message.role === "user" || (message.role === "agent" && !message.streaming);

  const branch = async () => {
    try {
      const project = await api.branch(message.id);
      // The new project arrives via the event stream; open it once it is there.
      setTimeout(() => openProject(project.id), 80);
    } catch (error) {
      fail()(error);
    }
  };

  const markUnread = async () => {
    try {
      const project = await api.markUnread(message.projectId, message.id);
      setReadHold(message.projectId);
      setUnreadMark(message.projectId, project.lastReadAt);
      toast.success(t("chat.markedUnread"));
    } catch (error) {
      fail()(error);
    }
  };

  const quote = () => {
    setQuote(message.projectId, message);
    select({ messageId: null });
    // The composer focuses itself when a quote is set.
  };

  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
  const copyMessageLink = () => {
    const { projects, agents } = getState();
    const project = projects.find((x) => x.id === message.projectId);
    const name = projectName(project, agents.find((a) => a.id === project?.agentId)?.name, t("project.general"));
    const snippet = messageSnippet(text);
    const title = [name, snippet].filter(Boolean).join(" › ");
    void copyLink(projectLink(message.projectId, message.id), title)
      .then(() => toast.success(t("knowledge.linkCopied")))
      .catch(fail());
  };
  const sheetAction = (action: () => void) => () => {
    setSheet(false);
    action();
  };

  if (TOUCH) {
    return (
      <>
        <span ref={anchor} hidden />
        <Sheet open={sheet} onOpenChange={setSheet}>
          <SheetContent side="bottom" className="gap-0 rounded-t-2xl pb-[max(env(safe-area-inset-bottom),1rem)]">
            <SheetHeader className="pb-2">
              <SheetTitle className="sr-only">{t("chat.more")}</SheetTitle>
            </SheetHeader>
            <div className="mt-6 flex justify-between gap-1 px-4 pb-3">
              {QUICK_EMOJI.slice(0, 7).map((emoji) => (
                <button
                  key={emoji}
                  type="button"
                  className="flex size-11 items-center justify-center rounded-full bg-muted text-xl active:scale-95"
                  onClick={sheetAction(() => void api.react(message.id, emoji).catch(fail()))}
                >
                  {emoji}
                </button>
              ))}
            </div>
            <div className="grid border-t px-2 pt-2">
              {[
                { icon: <QuoteIcon />, label: t("chat.quote"), run: quote },
                ...(text
                  ? [{ icon: <CopyIcon />, label: t("chat.copyText"), run: () => void copyText(text).then(() => toast.success(t("chat.textCopied"))) }]
                  : []),
                { icon: <LinkIcon />, label: t("knowledge.copyLink"), run: copyMessageLink },
                { icon: <SplitIcon />, label: t("knowledge.branch"), run: () => void branch() },
                { icon: <MailIcon />, label: t("chat.markUnread"), run: () => void markUnread() },
                ...(deletable ? [{ icon: <Trash2Icon />, label: t("chat.deleteMessage"), run: () => setConfirmDelete(true), destructive: true }] : []),
              ].map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={sheetAction(item.run)}
                  className={cn(
                    "flex items-center gap-3 rounded-lg px-3 py-3 text-left text-[15px] active:bg-muted [&_svg]:size-5 [&_svg]:text-muted-foreground",
                    "destructive" in item && item.destructive && "text-destructive [&_svg]:text-destructive",
                  )}
                >
                  {item.icon}
                  {item.label}
                </button>
              ))}
            </div>
          </SheetContent>
        </Sheet>
        {deletable && <DeleteConfirm open={confirmDelete} onOpenChange={setConfirmDelete} message={message} />}
      </>
    );
  }

  return (
    <>
      <div
        className={cn(
          "absolute -top-4 right-2 z-10 gap-0.5 rounded-full bg-popover p-1 text-popover-foreground shadow-lg ring-1 ring-foreground/10",
          menu ? "flex" : "hidden group-hover/msg:flex",
        )}
      >
        <DropdownMenu open={menu === "emoji"} onOpenChange={(open) => setMenu(open ? "emoji" : null)}>
          <Hint label={t("chat.react")}>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("chat.react")} />}>
              <SmilePlusIcon className="size-4" />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end" className="grid min-w-0 grid-cols-6 gap-0.5 p-1.5">
            {QUICK_EMOJI.map((emoji) => (
              <DropdownMenuItem
                key={emoji}
                className="justify-center px-1.5 py-1 text-lg leading-none"
                onClick={() => void api.react(message.id, emoji).catch(fail())}
              >
                {emoji}
              </DropdownMenuItem>
            ))}
          </DropdownMenuContent>
        </DropdownMenu>
        <Hint label={t("chat.quote")}>
          <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("chat.quote")} onClick={quote}>
            <QuoteIcon className="size-4" />
          </Button>
        </Hint>
        <Hint label={t("knowledge.copyLink")}>
          <Button
            variant="ghost"
            size="icon-sm"
            className="rounded-full"
            aria-label={t("knowledge.copyLink")}
            onClick={copyMessageLink}
          >
            <LinkIcon className="size-4" />
          </Button>
        </Hint>
        <Hint label={t("knowledge.branch")}>
          <Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("knowledge.branch")} onClick={() => void branch()}>
            <SplitIcon className="size-4" />
          </Button>
        </Hint>
        <DropdownMenu open={menu === "more"} onOpenChange={(open) => setMenu(open ? "more" : null)}>
          <Hint label={t("chat.more")}>
            <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" className="rounded-full" aria-label={t("chat.more")} />}>
              <MoreHorizontalIcon className="size-4" />
            </DropdownMenuTrigger>
          </Hint>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void markUnread()}>
              <MailIcon />
              {t("chat.markUnread")}
            </DropdownMenuItem>
            {deletable && (
              <>
                <DropdownMenuSeparator />
                <DropdownMenuItem variant="destructive" onClick={() => setConfirmDelete(true)}>
                  <Trash2Icon />
                  {t("chat.deleteMessage")}
                </DropdownMenuItem>
              </>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      {deletable && <DeleteConfirm open={confirmDelete} onOpenChange={setConfirmDelete} message={message} />}
    </>
  );
}

function DeleteConfirm({ open, onOpenChange, message }: { open: boolean; onOpenChange: (o: boolean) => void; message: Message }) {
  const { t } = useTranslation();
  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("chat.deleteMessageTitle")}</AlertDialogTitle>
          <AlertDialogDescription>
            {t(message.role === "agent" ? "chat.deleteAgentMessageBody" : "chat.deleteMessageBody")}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel>{t("agent.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={() => void api.deleteMessage(message.id).catch(fail())}>
            {t("chat.deleteMessage")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

/** Reaction pills under a message. Clicking one toggles your own reaction. */
export function Reactions({ message, className }: { message: Message; className?: string }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const profileName = useStore((s) => s.profile.name);
  if (message.reactions.length === 0) return null;
  const groups = new Map<string, string[]>();
  for (const r of message.reactions) groups.set(r.emoji, [...(groups.get(r.emoji) ?? []), r.by]);
  const nameOf = (by: string) =>
    by === "user" ? (profileName ?? t("chat.you")) : (agents.find((a: Agent) => a.id === by)?.name ?? "?");
  return (
    <div className={cn("flex flex-wrap gap-1", className)}>
      {[...groups].map(([emoji, by]) => {
        const mine = by.includes("user");
        return (
          <Hint key={emoji} label={by.map(nameOf).join(", ")}>
            <button
              type="button"
              aria-pressed={mine}
              onClick={() => void api.react(message.id, emoji).catch(fail())}
              className={cn(
                "flex h-6 items-center gap-1 rounded-full border bg-background px-2 text-xs tabular-nums transition-colors hover:bg-muted",
                mine && "border-foreground/25 bg-muted/60 hover:bg-muted",
              )}
            >
              <span className="text-sm leading-none">{emoji}</span>
              <span className="text-muted-foreground">{by.length}</span>
            </button>
          </Hint>
        );
      })}
    </div>
  );
}

/** The quoted message above a reply; click jumps to it. */
export function QuoteBlock({ message, onPrimary }: { message: Message; onPrimary?: boolean }) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const profileName = useStore((s) => s.profile.name);
  const quote = message.quote;
  if (!quote) return null;
  const author = quote.author === "user" ? (profileName ?? t("chat.you")) : (agents.find((a) => a.id === quote.author)?.name ?? "?");
  return (
    <button
      type="button"
      onClick={() => openProject(message.projectId, quote.messageId)}
      className={cn(
        "block w-full max-w-xl rounded-md border-l-2 py-1 pr-2 pl-2.5 text-left text-xs transition-colors",
        onPrimary
          ? "border-primary-foreground/50 bg-primary-foreground/10 hover:bg-primary-foreground/15"
          : "border-foreground/25 bg-muted/60 hover:bg-muted",
      )}
    >
      <span className="font-medium">{author}</span>
      <span className={cn("mt-0.5 line-clamp-3 whitespace-pre-wrap", onPrimary ? "opacity-80" : "text-muted-foreground")}>
        {quote.text || "…"}
      </span>
    </button>
  );
}
