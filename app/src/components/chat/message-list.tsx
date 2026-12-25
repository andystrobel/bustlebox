import type { TFunction } from "i18next";
import { createContext, useCallback, useContext, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconArrowsLeftRight as ArrowLeftRightIcon, IconWaveform as AudioLinesIcon, IconChevronRight as ChevronRightIcon, IconDownload as DownloadIcon, IconGitBranch as GitBranchIcon, IconLoader2 as LoaderCircleIcon } from "@tabler/icons-react";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { IconArrowBackUp as Undo2Icon } from "@tabler/icons-react";
import { AGENT_HOP_LIMIT, type Agent, type MessagePart, type Message as ChatMessage, type Project, type ProjectActivity, type VoiceSession } from "@server/protocol.ts";
import { Message, MessageAvatar, MessageContent, MessageHeader } from "@/components/ui/message";
import {
  MessageScroller,
  MessageScrollerButton,
  MessageScrollerContent,
  MessageScrollerItem,
  MessageScrollerProvider,
  MessageScrollerViewport,
  useMessageScroller,
} from "@/components/ui/message-scroller";
import { Button } from "@/components/ui/button";
import { AgentAvatar, UserAvatar } from "@/components/agent-avatar";
import { AgentFileContext, ApprovalCard, ErrorPart, FileLink, MarkdownText, ToolGroup, ProjectChip, TrustCard, filePath, groupParts } from "./message-parts";
import { RoutineCard } from "./routine-card";
import { SettingCard } from "./setting-card";
import { ResizeHandle, useStoredWidth } from "@/components/resize-handle";
import { agentFileUrl, api, fileUrl, openExternal } from "@/lib/api";
import { clearUnreadJump, ensureMessageLoaded, ensureUnreadLoaded, loadOlder, openProject, select, useStore } from "@/lib/store";
import { MessageActions, QuoteBlock, Reactions } from "./message-actions";
import { formatTime, modelDisplayName } from "@/lib/format";
import { cn } from "@/lib/utils";
import { FileTileBody } from "./file-tile";
import { DocumentViewer, attachmentDoc, opensInApp, type ViewerDoc } from "./document-viewer";

/** Consecutive messages of one author within this window share one header (timeline view). */
const GROUP_WINDOW_MS = 5 * 60 * 1000;

type View = Project["view"];

/** "NO_REPLY" (an agent letting a reaction pass) is never shown, not even while it streams. */
function isSilentReply(message: ChatMessage): boolean {
  if (message.role !== "agent" || !message.streaming) return false;
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("").trim();
  return text.length > 0 && "NO_REPLY".startsWith(text);
}

/**
 * A finished agent message made only of tool calls has nothing to show while tool calls are
 * hidden (e.g. the part closed off when a message is steered into a running turn). Without
 * this it would render as an empty header. Switching tool calls on brings it back.
 */
function isInvisible(message: ChatMessage, showTools: boolean): boolean {
  if (showTools || message.role !== "agent" || message.streaming || message.attachments.length > 0) return false;
  return message.parts.length > 0 && message.parts.every((p) => p.type === "tool");
}

export function MessageList({ messages: all, project, owner }: { messages: ChatMessage[]; project: Project; owner: Agent }) {
  const { t } = useTranslation();
  const showTools = useStore((s) => s.showTools);
  const messages = all.filter((m) => !isSilentReply(m) && !isInvisible(m, showTools));
  const olderAvailable = useStore((s) => s.olderAvailable[project.id] ?? false);
  const [loadingOlder, setLoadingOlder] = useState(false);
  const onViewportScroll = (event: React.UIEvent<HTMLDivElement>) => {
    // Lazy history: the next page loads shortly before the top is reached.
    if (event.currentTarget.scrollTop > 400 || !olderAvailable || loadingOlder) return;
    setLoadingOlder(true);
    void loadOlder(project.id).finally(() => setLoadingOlder(false));
  };
  const agents = useStore((s) => s.agents);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const view: View = project.view ?? "timeline";

  const [openExchange, setOpenExchange] = useState<string | null>(null);
  const [openCall, setOpenCall] = useState<string | null>(null);
  const calls = useStore((s) => s.voiceSessions[project.id]) ?? NO_CALLS;
  // The agents' conversation panel: width dragged at its left edge, the same for every project.
  const [exchangeWidth, setExchangeWidth, resetExchangeWidth] = useStoredWidth("bustlebox.exchangeWidth", 560, 360, 1200);
  const [highlight, setHighlight] = useState<string | null>(null);
  // A message jumped to from search or a link is highlighted briefly.
  useEffect(() => {
    if (!highlight) return;
    const timer = setTimeout(() => setHighlight(null), 2500);
    return () => clearTimeout(timer);
  }, [highlight]);

  // Blue "new" line above the first unread message. Own messages after the
  // marker don't count, unless the user marked exactly that one as unread.
  const unreadMark = useStore((s) => s.unreadMarks[project.id]);
  const firstUnread =
    unreadMark === undefined
      ? undefined
      : messages.find((m) => m.createdAt > unreadMark && m.role !== "system" && (m.role !== "user" || m.createdAt === unreadMark + 1));
  // Agent-to-agent messages are folded into one exchange row (like Grok Bot); everything of a
  // voice call (transcript, tasks, results) into one call row where the call began.
  const items: Array<
    | { kind: "message"; message: ChatMessage; index: number }
    | { kind: "exchange"; id: string; messages: ChatMessage[] }
    | { kind: "call"; id: string; messages: ChatMessage[] }
  > = [];
  const callItems = new Map<string, { kind: "call"; id: string; messages: ChatMessage[] }>();
  const callEnd = new Map(calls.map((c) => [c.id, c.endedAt]));
  // A result that comes after hanging up shows in the chat, not hidden in the call row.
  const inCall = (m: ChatMessage) => {
    if (!m.voiceSessionId) return false;
    const end = callEnd.get(m.voiceSessionId);
    return end === undefined || end === null || m.createdAt <= end || m.role !== "agent";
  };
  messages.forEach((message, index) => {
    if (inCall(message)) {
      const callId = message.voiceSessionId!;
      const existing = callItems.get(callId);
      if (existing) existing.messages.push(message);
      else {
        const item = { kind: "call" as const, id: callId, messages: [message] };
        callItems.set(callId, item);
        items.push(item);
      }
    } else if (isExchangeMessage(message)) {
      const last = items.at(-1);
      if (last?.kind === "exchange") last.messages.push(message);
      else items.push({ kind: "exchange", id: message.id, messages: [message] });
    } else {
      items.push({ kind: "message", message, index });
    }
  });
  // A running call shows its row before anything was said.
  for (const call of calls) {
    if (call.endedAt === null && !callItems.has(call.id)) items.push({ kind: "call", id: call.id, messages: [] });
  }
  const lastItem = items.at(-1);
  const liveExchange = lastItem?.kind === "exchange" ? lastItem : null;
  const exchangeAgents = new Set(liveExchange ? participants(liveExchange.messages) : []);

  // Agents that are busy but have no visible streaming reply yet.
  const pending = Object.entries(project.agentActivity).filter(
    ([agentId, activity]) =>
      activity !== "idle" &&
      activity !== "error" &&
      !exchangeAgents.has(agentId) &&
      !messages.some((m) => m.role === "agent" && m.agentId === agentId && m.streaming && !isExchangeMessage(m)) &&
      // Working on a task from the running call: the call row shows that.
      !calls.some((c) => c.endedAt === null && c.agentId === agentId),
  );
  const exchangeBusy = (list: ChatMessage[]) =>
    participants(list).some((id) => {
      const a = project.agentActivity[id];
      return a !== undefined && a !== "idle" && a !== "error";
    });
  const opened = items.find((i) => i.kind === "exchange" && i.id === openExchange) as
    | { kind: "exchange"; id: string; messages: ChatMessage[] }
    | undefined;
  const openedCall = items.find((i) => i.kind === "call" && i.id === openCall) as
    | { kind: "call"; id: string; messages: ChatMessage[] }
    | undefined;
  const openedSession = openedCall ? calls.find((c) => c.id === openedCall.id) : undefined;

  if (messages.length === 0 && pending.length === 0) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center gap-2 p-8 text-center">
        <AgentAvatar agent={owner} className="mb-1 size-12 text-lg" />
        <p className="text-sm font-medium">{t("chat.empty", { name: owner.name })}</p>
        <p className="max-w-sm text-xs text-muted-foreground">{t("chat.emptyHint")}</p>
      </div>
    );
  }

  const continues = (index: number) => {
    if (index > 0 && (isExchangeMessage(messages[index - 1]!) || inCall(messages[index - 1]!))) return false;
    if (index === 0) return false;
    const prev = messages[index - 1]!;
    const cur = messages[index]!;
    return (
      prev.role === cur.role &&
      prev.role !== "system" &&
      prev.agentId === cur.agentId &&
      cur.createdAt - prev.createdAt < GROUP_WINDOW_MS
    );
  };

  return (
    // Follows the bottom like a chat: the newest message sits right above the composer.
    <OpenCallContext.Provider value={setOpenCall}>
    <MessageScrollerProvider autoScroll>
      <StickToOwnMessage messages={messages} />
      <LinkJump projectId={project.id} messages={messages} items={items} onArrive={setHighlight} />
      <UnreadJump projectId={project.id} mark={unreadMark} target={firstUnread ? (firstExchangeIdOf(firstUnread, items) ?? firstUnread.id) : undefined} />
      <MessageScroller className="flex-1">
        <MessageScrollerViewport preserveScrollOnPrepend onScroll={onViewportScroll}>
          <MessageScrollerContent
            className={cn("mx-auto w-full max-w-3xl px-6 py-6 max-md:px-3 max-md:py-4", view === "timeline" ? "gap-0" : "gap-5")}
          >
            {olderAvailable && (
              <div className="flex justify-center py-2 text-xs text-muted-foreground" aria-live="polite">
                {loadingOlder ? (
                  <span className="flex items-center gap-1.5">
                    <LoaderCircleIcon className="size-3.5 animate-spin" />
                    {t("chat.loadingOlder")}
                  </span>
                ) : (
                  <button
                    type="button"
                    className="rounded-full border px-3 py-1 hover:bg-muted"
                    onClick={() => {
                      setLoadingOlder(true);
                      void loadOlder(project.id).finally(() => setLoadingOlder(false));
                    }}
                  >
                    {t("chat.loadOlder")}
                  </button>
                )}
              </div>
            )}
            {items.map((item) => {
              if (item.kind === "call") {
                const session = calls.find((c) => c.id === item.id);
                return (
                  <MessageScrollerItem
                    key={`c-${item.id}`}
                    messageId={`c-${item.id}`}
                    className={cn("relative", firstUnread && item.messages.includes(firstUnread) && "[content-visibility:visible]")}
                  >
                    {firstUnread && item.messages.includes(firstUnread) && <UnreadLine inGap={view !== "timeline"} />}
                    <CallRow messages={item.messages} session={session} agents={byId} onOpen={() => setOpenCall(item.id)} />
                  </MessageScrollerItem>
                );
              }
              if (item.kind === "exchange") {
                return (
                  <MessageScrollerItem
                    key={`x-${item.id}`}
                    messageId={`x-${item.id}`}
                    // The unread line may sit above the item (bubbles): no paint clipping then.
                    className={cn("relative", firstUnread && item.messages.includes(firstUnread) && "[content-visibility:visible]")}
                  >
                    {firstUnread && item.messages.includes(firstUnread) && <UnreadLine inGap={view !== "timeline"} />}
                    <ExchangeRow
                      messages={item.messages}
                      agents={byId}
                      busy={item === liveExchange && exchangeBusy(item.messages)}
                      onOpen={() => setOpenExchange(item.id)}
                    />
                  </MessageScrollerItem>
                );
              }
              const { message, index } = item;
              return (
              <MessageScrollerItem
                key={message.id}
                messageId={message.id}
                id={`msg-${message.id}`}
                className={cn("group/msg relative rounded-lg transition-colors duration-700 [content-visibility:visible]", highlight === message.id && "bg-amber-500/15")}
              >
                {firstUnread?.id === message.id && <UnreadLine inGap={view !== "timeline"} />}
                {message.role !== "system" && !message.streaming && <MessageActions message={message} />}
                {message.role === "system" ? (
                  <SystemNote message={message} />
                ) : view === "timeline" ? (
                  <TimelineRow
                    message={message}
                    agent={byId.get(message.agentId ?? "")}
                    guest={message.role === "agent" && message.agentId !== owner.id}
                    continuation={continues(index)}
                    activity={message.agentId ? project.agentActivity[message.agentId] : undefined}
                    owner={owner}
                    agents={agents}
                  />
                ) : message.role === "user" ? (
                  <UserBubble message={message} owner={owner} agents={agents} continuation={continues(index)} />
                ) : (
                  <AgentBubble
                    message={message}
                    agent={byId.get(message.agentId ?? "")}
                    guest={message.agentId !== owner.id}
                    activity={message.agentId ? project.agentActivity[message.agentId] : undefined}
                    agents={agents}
                    continuation={continues(index)}
                  />
                )}
              </MessageScrollerItem>
              );
            })}
            {pending.map(([agentId, activity]) => (
              <MessageScrollerItem key={`pending-${agentId}`}>
                {view === "timeline" ? (
                  <TimelinePending agent={byId.get(agentId)} activity={activity} guest={agentId !== owner.id} />
                ) : (
                  <PendingBubble agent={byId.get(agentId)} activity={activity} guest={agentId !== owner.id} />
                )}
              </MessageScrollerItem>
            ))}
          </MessageScrollerContent>
        </MessageScrollerViewport>
        <MessageScrollerButton />
      </MessageScroller>
      <Sheet open={!!opened} onOpenChange={(open) => !open && setOpenExchange(null)}>
        <SheetContent side="right" className="max-w-[92vw] gap-0 p-0 data-[side=right]:w-auto data-[side=right]:sm:max-w-[92vw]" style={{ width: exchangeWidth }}>
          <ResizeHandle
            edge="left"
            width={exchangeWidth}
            onWidth={setExchangeWidth}
            onReset={resetExchangeWidth}
            label={t("chat.resizePanel")}
            className="absolute inset-y-0 -left-1"
          />
          {opened && (
            <>
              <SheetHeader className="border-b">
                <SheetTitle className="flex items-center gap-2">
                  <ExchangeTitle messages={opened.messages} agents={byId} />
                </SheetTitle>
                <SheetDescription>{t("chat.exchangeHint")}</SheetDescription>
              </SheetHeader>
              <div className="flex-1 overflow-y-auto px-5 py-2">
                {opened.messages.map((message) => (
                  <TimelineRow
                    key={message.id}
                    message={message}
                    agent={byId.get(message.agentId ?? "")}
                    guest={false}
                    continuation={false}
                    activity={message.agentId ? project.agentActivity[message.agentId] : undefined}
                    owner={owner}
                    agents={agents}
                  />
                ))}
              </div>
            </>
          )}
        </SheetContent>
      </Sheet>
      <Sheet open={!!openedCall} onOpenChange={(open) => !open && setOpenCall(null)}>
        <SheetContent side="right" className="max-w-[92vw] gap-0 p-0 data-[side=right]:w-auto data-[side=right]:sm:max-w-[92vw]" style={{ width: exchangeWidth }}>
          <ResizeHandle
            edge="left"
            width={exchangeWidth}
            onWidth={setExchangeWidth}
            onReset={resetExchangeWidth}
            label={t("chat.resizePanel")}
            className="absolute inset-y-0 -left-1"
          />
          {openedCall && (
            <CallPanel
              results={messages.filter((m) => m.parts.some((p) => p.type === "call_result" && p.sessionId === openedCall.id))}
              onShowResult={(id) => (setOpenCall(null), select({ messageId: id }))}
              messages={openedCall.messages}
              session={openedSession}
              agent={byId.get(openedSession?.agentId ?? owner.id) ?? owner}
              owner={owner}
              agents={agents}
              activity={project.agentActivity}
            />
          )}
        </SheetContent>
      </Sheet>
    </MessageScrollerProvider>
    </OpenCallContext.Provider>
  );
}

/** Scroller id of the exchange or call row that holds a message, if it is folded into one. */
function firstExchangeIdOf(message: ChatMessage, items: Array<{ kind: string; id?: string; messages?: ChatMessage[] }>): string | null {
  const row = items.find((i) => (i.kind === "exchange" || i.kind === "call") && i.messages?.includes(message));
  if (row?.kind === "call") return `c-${row.id}`;
  return row ? `x-${row.id}` : null;
}

/**
 * Jump to a message from search or a link. Through the scroller, a frame after the
 * content is in: a plain scrollIntoView was overridden by the scroller's own
 * positioning when the project had just been opened (it went to the bottom).
 */
function LinkJump({
  projectId,
  messages,
  items,
  onArrive,
}: {
  projectId: string;
  messages: ChatMessage[];
  items: Array<{ kind: string; id?: string; messages?: ChatMessage[] }>;
  onArrive: (messageId: string) => void;
}) {
  const target = useStore((s) => s.selection.messageId);
  const { scrollToMessage } = useMessageScroller();
  useEffect(() => {
    if (!target) return;
    const message = messages.find((m) => m.id === target);
    if (!message) {
      // Older than the loaded pages: load from there on, then this runs again.
      void ensureMessageLoaded(projectId, target).catch(() => undefined);
      return;
    }
    // The link wins over the jump to the unread line.
    clearUnreadJump();
    const anchor = firstExchangeIdOf(message, items) ?? message.id;
    const frame = requestAnimationFrame(() => {
      scrollToMessage(anchor, { align: "center" });
      onArrive(message.id);
      select({ messageId: null });
    });
    return () => cancelAnimationFrame(frame);
  }, [target, messages.length]);
  return null;
}

/** Sending a message always brings the chat back to the bottom, even when scrolled up. */
function StickToOwnMessage({ messages }: { messages: ChatMessage[] }) {
  const { scrollToEnd } = useMessageScroller();
  const last = messages.at(-1);
  const ownLast = last?.role === "user" ? last.id : null;
  useEffect(() => {
    if (!ownLast) return;
    const frame = requestAnimationFrame(() => scrollToEnd({ behavior: "smooth" }));
    return () => cancelAnimationFrame(frame);
  }, [ownLast]);
  return null;
}

/** Coming to a project with unread messages: jump to the blue line once it is rendered. */
function UnreadJump({ projectId, mark, target }: { projectId: string; mark: number | undefined; target: string | undefined }) {
  const pending = useStore((s) => s.jumpToUnreadProjectId === projectId);
  const { scrollToMessage } = useMessageScroller();
  useEffect(() => {
    if (!pending || mark === undefined) return;
    if (!target) {
      // Older than the loaded page: load from the marker on, then this runs again.
      void ensureUnreadLoaded(projectId, mark).catch(() => undefined);
      return;
    }
    // A frame later, so the scroller's own positioning for the new content comes first.
    const frame = requestAnimationFrame(() => {
      scrollToMessage(target, { align: "start", scrollMargin: 16 });
      clearUnreadJump();
    });
    return () => cancelAnimationFrame(frame);
  }, [pending, mark, target]);
  return null;
}

/**
 * 1 px line above the first unread message, in the blue of the sidebar dot.
 * Timeline rows bring their own top padding; bubbles sit flush in a 20 px
 * gap (gap-5), so there the line goes into the middle of that gap.
 */
function UnreadLine({ inGap }: { inGap: boolean }) {
  const { t } = useTranslation();
  return (
    <div
      role="separator"
      aria-label={t("sidebar.unread")}
      className={cn("pointer-events-none absolute inset-x-0 z-10 h-px bg-sky-500", inGap ? "-top-2.5" : "top-0")}
    />
  );
}

/** An agent message addressed to other agents (or a reply within such an exchange). */
function isExchangeMessage(message: ChatMessage): boolean {
  if (message.role !== "agent") return false;
  if (message.mentions.length > 0) return true;
  // While streaming, a reply that opens with "@" is most likely addressed to
  // another agent: keep it out of the project until the name is complete.
  const first = message.parts.find((p) => p.type === "text");
  return message.streaming && first?.type === "text" && first.text.trimStart().startsWith("@");
}

function participants(messages: ChatMessage[]): string[] {
  const ids: string[] = [];
  for (const m of messages) {
    for (const id of [m.agentId, ...m.mentions]) if (id && !ids.includes(id)) ids.push(id);
  }
  return ids;
}

function ExchangeTitle({ messages, agents }: { messages: ChatMessage[]; agents: Map<string, Agent> }) {
  const ids = participants(messages);
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      {ids.map((id, i) => (
        <span key={id} className="flex min-w-0 items-center gap-1.5">
          {i > 0 && <ArrowLeftRightIcon className="size-3.5 shrink-0 text-muted-foreground" />}
          <AgentAvatar agent={agents.get(id)} className="size-5 text-[10px]" />
          <span className="truncate font-medium">{agents.get(id)?.name ?? "?"}</span>
        </span>
      ))}
    </span>
  );
}

function pendingBlock(
  pending: Array<{ message: ChatMessage; part: MessagePart }>,
  agents: Map<string, Agent>,
  t: TFunction,
) {
  if (pending.length === 0) return null;
  return (
    <div className="grid w-full max-w-xl gap-3">
      {pending.map(({ message, part }) => (
        <div key={(part as { id: string }).id} className="grid gap-1.5">
          <p className="px-1 text-xs font-medium text-sky-800 dark:text-sky-300">
            {t("chat.needsApproval", { name: agents.get(message.agentId ?? "")?.name ?? "?" })}
          </p>
          {part.type === "approval" ? <ApprovalCard part={part} /> : part.type === "trust" ? <TrustCard part={part} /> : null}
        </div>
      ))}
    </div>
  );
}

/** One line in the main conversation that stands for a whole agent exchange. */
function ExchangeRow({
  messages,
  agents,
  busy,
  onOpen,
}: {
  messages: ChatMessage[];
  agents: Map<string, Agent>;
  busy: boolean;
  onOpen: () => void;
}) {
  const { t, i18n } = useTranslation();
  // A decision the user has to make never stays hidden in the folded exchange.
  const pending = messages.flatMap((m) =>
    m.parts
      .filter((p) => (p.type === "approval" || p.type === "trust") && p.status === "pending")
      .map((p) => ({ message: m, part: p })),
  );
  return (
    <div className="grid justify-items-center gap-2 py-2">
      {pendingBlock(pending, agents, t)}
      <button
        type="button"
        onClick={onOpen}
        className="group/x flex max-w-full items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs shadow-xs transition-colors hover:bg-muted"
      >
        <ExchangeTitle messages={messages} agents={agents} />
        <span className="text-muted-foreground">·</span>
        {busy ? (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-amber-500" />
            {t("chat.exchangeRunning")}
          </span>
        ) : (
          <span className="text-muted-foreground">
            {t("chat.exchangeCount", { count: messages.length })} · {formatTime(messages.at(-1)!.createdAt, i18n.language)}
          </span>
        )}
        <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform group-hover/x:translate-x-0.5" />
      </button>
    </div>
  );
}

const NO_CALLS: VoiceSession[] = [];

/** Opens a call's conversation in the side panel (from a result of the call in the chat). */
const OpenCallContext = createContext<((sessionId: string) => void) | null>(null);

/** Length of a call in minutes (at least 1), running calls up to now. */
function callMinutes(session: VoiceSession | undefined, now: number): number {
  if (!session) return 1;
  return Math.max(1, Math.round(((session.endedAt ?? now) - session.startedAt) / 60_000));
}

/** Ticks once a minute while a call runs (its length in the row). */
function useMinuteClock(running: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, [running]);
  return now;
}

function CallTitle({ session, agents }: { session: VoiceSession | undefined; agents: Map<string, Agent> }) {
  const { t } = useTranslation();
  const agent = agents.get(session?.agentId ?? "");
  return (
    <span className="flex min-w-0 items-center gap-1.5">
      <UserAvatar className="size-5 text-[10px]" />
      <AudioLinesIcon className="size-3.5 shrink-0 text-muted-foreground" />
      <AgentAvatar agent={agent} className="size-5 text-[10px]" />
      <span className="truncate font-medium">{t("chat.callTitle")}</span>
    </span>
  );
}

/** One line in the main conversation that stands for a whole voice call (docs/voice.md, "In the chat"). */
function CallRow({
  messages,
  session,
  agents,
  onOpen,
}: {
  messages: ChatMessage[];
  session: VoiceSession | undefined;
  agents: Map<string, Agent>;
  onOpen: () => void;
}) {
  const { t, i18n } = useTranslation();
  const running = session?.endedAt === null;
  const now = useMinuteClock(running);
  // A decision the user has to make never stays hidden in the folded call.
  const pending = messages.flatMap((m) =>
    m.parts
      .filter((p) => (p.type === "approval" || p.type === "trust") && p.status === "pending")
      .map((p) => ({ message: m, part: p })),
  );
  const tasks = session?.taskCount ?? messages.filter((m) => m.role === "user" && m.parts.some((p) => p.type === "text")).length;
  return (
    <div className="grid justify-items-center gap-2 py-2">
      {pendingBlock(pending, agents, t)}
      <button
        type="button"
        onClick={onOpen}
        className="group/x flex max-w-full items-center gap-2 rounded-full border bg-background px-3 py-1.5 text-xs shadow-xs transition-colors hover:bg-muted"
      >
        <CallTitle session={session} agents={agents} />
        <span className="text-muted-foreground">·</span>
        {running ? (
          <span className="flex items-center gap-1.5 text-muted-foreground">
            <span className="size-1.5 animate-pulse rounded-full bg-emerald-500" />
            {t("chat.callRunning")} · {t("chat.callMinutes", { count: callMinutes(session, now) })}
          </span>
        ) : (
          <span className="truncate text-muted-foreground">
            {t("chat.callMinutes", { count: callMinutes(session, now) })}
            {tasks > 0 && <> · {t("chat.callTasks", { count: tasks })}</>} · {formatTime(session?.startedAt ?? messages[0]?.createdAt ?? now, i18n.language)}
          </span>
        )}
        <ChevronRightIcon className="size-3.5 text-muted-foreground transition-transform group-hover/x:translate-x-0.5" />
      </button>
    </div>
  );
}

/** One line in the call panel: who, when, what. */
function CallLine({ name, avatar, at, text, interrupted }: { name: string; avatar: React.ReactNode; at: number; text: string; interrupted?: boolean }) {
  const { t, i18n } = useTranslation();
  return (
    <div className="flex gap-2.5 py-1.5">
      {avatar}
      <div className="grid min-w-0 gap-0.5">
        <span className="text-xs text-muted-foreground">
          <span className="font-medium text-foreground">{name}</span> · {formatTime(at, i18n.language)}
        </span>
        <p className="chat-text whitespace-pre-wrap select-text [overflow-wrap:anywhere]">{text}</p>
        {interrupted && <span className="text-xs text-muted-foreground italic">{t("chat.callInterrupted")}</span>}
      </div>
    </div>
  );
}

/** The side panel of a call: everything said, the tasks and their results. The summary is for the agent only. */
function CallPanel({
  results,
  onShowResult,
  messages,
  session,
  agent,
  owner,
  agents,
  activity,
}: {
  results: ChatMessage[];
  onShowResult: (messageId: string) => void;
  messages: ChatMessage[];
  session: VoiceSession | undefined;
  agent: Agent;
  owner: Agent;
  agents: Agent[];
  activity: Project["agentActivity"];
}) {
  const { t, i18n } = useTranslation();
  const profileName = useStore((s) => s.profile.name);
  const byId = new Map(agents.map((a) => [a.id, a]));
  const running = session?.endedAt === null;
  const now = useMinuteClock(running);
  const tasks = session?.taskCount ?? 0;
  return (
    <>
      <SheetHeader className="border-b">
        <SheetTitle className="flex items-center gap-2">
          <CallTitle session={session} agents={byId} />
        </SheetTitle>
        <SheetDescription>
          {formatTime(session?.startedAt ?? messages[0]?.createdAt ?? now, i18n.language)} · {t("chat.callMinutes", { count: callMinutes(session, now) })}
          {tasks > 0 && <> · {t("chat.callTasks", { count: tasks })}</>}
          {running && <> · {t("chat.callRunning")}</>}
        </SheetDescription>
      </SheetHeader>
      <div className="grid flex-1 content-start gap-1 overflow-y-auto px-5 py-3">
        {messages.length === 0 && <p className="py-6 text-center text-sm text-muted-foreground">{t("chat.callEmpty")}</p>}
        {messages.map((message) => {
          const voice = message.parts.find((p) => p.type === "voice");
          if (voice?.type === "voice") {
            const user = voice.speaker === "user";
            return (
              <CallLine
                key={message.id}
                name={user ? (profileName ?? t("chat.you")) : agent.name}
                avatar={user ? <UserAvatar className="size-6 text-[10px]" /> : <AgentAvatar agent={agent} className="size-6 text-[10px]" />}
                at={message.createdAt}
                text={voice.text}
                interrupted={voice.interrupted}
              />
            );
          }
          // The task text is the voice's paraphrase of what the user said (already shown above): not shown again.
          if (message.role === "user") return null;
          return (
            <TimelineRow
              key={message.id}
              message={message}
              agent={byId.get(message.agentId ?? "")}
              guest={false}
              continuation={false}
              activity={message.agentId ? activity[message.agentId] : undefined}
              owner={owner}
              agents={agents}
              callResult
            />
          );
        })}
      </div>
      {results.length > 0 && (
        <div className="grid gap-1.5 border-t px-5 py-3">
          <p className="text-xs font-medium text-muted-foreground">{t("chat.callResults")}</p>
          {results.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => onShowResult(m.id)}
              className="truncate rounded-md border px-2.5 py-1.5 text-left text-sm hover:bg-muted"
            >
              {resultLabel(m) || t("chat.callResultFiles")}
            </button>
          ))}
        </div>
      )}
      <p className="border-t px-5 py-2.5 text-xs text-muted-foreground">{t("chat.callHint", { name: agent.name })}</p>
    </>
  );
}

// ---------------------------------------------------------------- shared pieces

/** Splits text into plain parts and @Name mentions of known agents. */
export function splitMentions(text: string, agents: Pick<Agent, "name">[]): Array<{ text: string; mention: boolean }> {
  if (agents.length === 0 || !text.includes("@")) return [{ text, mention: false }];
  const names = agents
    .map((a) => a.name)
    .sort((a, b) => b.length - a.length)
    .map((n) => n.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
  const pattern = new RegExp(`(@(?:${names.join("|")}))(?![\\p{L}\\p{N}_])`, "giu");
  return text.split(pattern).map((piece, i) => ({ text: piece, mention: i % 2 === 1 }));
}

function MentionText({ text, agents }: { text: string; agents: Agent[] }) {
  // Project links first (chips with the project title), then @mentions.
  const segments = text.split(/(bustlebox:\/\/(?:project|topic)\/[\w-]+(?:\?message=[\w-]+)?)/g);
  return (
    <>
      {segments.map((segment, s) =>
        s % 2 === 1 ? (
          <ProjectChip key={`l${s}`} link={segment} />
        ) : (
          <MentionPieces key={`t${s}`} text={segment} agents={agents} />
        ),
      )}
    </>
  );
}

function MentionPieces({ text, agents }: { text: string; agents: Agent[] }) {
  return (
    <>
      {splitMentions(text, agents).map((piece, i) =>
        piece.mention ? (
          <span key={i} className="mention-chip mx-0.5 px-1.5">
            {piece.text}
          </span>
        ) : (
          piece.text
        ),
      )}
    </>
  );
}

/** Agent markdown with mention chips: chips are inserted as inline code-free spans. */
function AgentParts({ message, agents }: { message: ChatMessage; agents: Agent[] }) {
  const showTools = useStore((s) => s.showTools);
  const [reading, setReading] = useState<ViewerDoc | null>(null);
  // Paths the agent names open the file as it is now (read from its computer on every click).
  const openFile = useCallback(
    (path: string) => {
      if (!message.agentId) return;
      const url = agentFileUrl(message.projectId, message.agentId, path);
      const name = path.split("/").pop() ?? path;
      if (opensInApp({ name })) setReading({ name, url, key: `${url}#${Date.now()}` });
      else void openExternal(url).catch(() => undefined);
    },
    [message.projectId, message.agentId],
  );
  return (
    <AgentFileContext.Provider value={message.agentId ? openFile : null}>
      {/* Mounted only while open: every agent answer has this, most never use it. */}
      {reading && <DocumentViewer file={reading} onClose={() => setReading(null)} />}
      {groupParts(message.parts).map((group, index) => {
        if (group.type === "tools") return showTools ? <ToolGroup key={index} tools={group.tools} /> : null;
        if (group.type === "text") return <MarkdownText key={index} text={group.text} mentionNames={agents.map((a) => a.name)} />;
        if (group.type === "approval") return <ApprovalCard key={group.id} part={group} />;
        if (group.type === "error") return <ErrorPart key={index} text={group.text} />;
        if (group.type === "trust") return <TrustCard key={group.id} part={group} />;
        if (group.type === "routine") return <RoutineCard key={`${group.routineId}-${index}`} part={group} messageId={message.id} />;
        if (group.type === "setting") {
          const name = agents.find((a) => a.id === message.agentId)?.name ?? "";
          return <SettingCard key={group.id} part={group} messageId={message.id} agentName={name} />;
        }
        if (group.type === "call_result") return <CallResultChip key={`call-${index}`} sessionId={group.sessionId} />;
        return null;
      })}
      {message.parts.map((p) => (p.type === "call_result" && p.files.length > 0 ? <CallResultFiles key="files" files={p.files} open={message.agentId ? openFile : null} /> : null))}
    </AgentFileContext.Provider>
  );
}

function Attachments({ message, className }: { message: ChatMessage; className?: string }) {
  const { t } = useTranslation();
  const [reading, setReading] = useState<ViewerDoc | null>(null);
  if (message.attachments.length === 0) return null;
  // Documents (Markdown, text) open in a panel next to the chat; the rest in the browser
  // (PDF, PNG, HTML … are shown there); "download" saves it.
  const open = (a: ChatMessage["attachments"][number], download = false) => {
    if (!download && opensInApp(a)) return setReading(attachmentDoc(a));
    void openExternal(fileUrl(a) + (download ? "&download=1" : "")).catch(() => undefined);
  };
  return (
    <div className={cn("flex flex-wrap items-start gap-1.5", className)}>
      <DocumentViewer file={reading} onClose={() => setReading(null)} />
      {message.attachments.map((a) =>
        a.mime.startsWith("image/") ? (
          <button
            key={a.sha256}
            type="button"
            title={`${a.name} · ${t("chat.openFile")}`}
            onClick={() => open(a)}
            className="group/img relative overflow-hidden rounded-lg border"
          >
            <img src={fileUrl(a)} alt={a.name} className="max-h-48 max-w-64 object-cover" />
          </button>
        ) : (
          <div key={a.sha256} className="flex max-w-80 items-center gap-1 rounded-lg border bg-muted/30 p-1.5 pr-1.5 text-sm">
            <button
              type="button"
              onClick={() => open(a)}
              title={`${a.name} · ${t(opensInApp(a) ? "chat.readFile" : "chat.openFile")}`}
              className="group/file flex min-w-0 items-center gap-2.5 rounded-md pr-1"
            >
              <FileTileBody name={a.name} mime={a.mime} size={a.size} />
            </button>
            <Button variant="ghost" size="icon-xs" className="ml-auto shrink-0" title={t("chat.downloadFile")} onClick={() => open(a, true)}>
              <DownloadIcon />
            </Button>
          </div>
        ),
      )}
    </div>
  );
}

function DeliveryState({ message, owner, align }: { message: ChatMessage; owner: Agent; align: "start" | "end" }) {
  const { t } = useTranslation();
  const queued = message.delivery === "queued";
  if (!(queued && message.mode) && !(message.delivery === "delivered" && message.mode) && message.delivery !== "cancelled") {
    return null;
  }
  return (
    <div className={cn("flex items-center gap-2 text-[11px] text-muted-foreground", align === "end" && "justify-end")}>
      {queued && message.mode && (
        <>
          <span>{t("chat.queued")}</span>
          <button
            type="button"
            className="rounded border px-1.5 py-0.5 hover:bg-muted"
            title={t("chat.modeHint", { name: owner.name })}
            onClick={() => void api.setQueuedMode(message.id, message.mode === "steer" ? "after" : "steer")}
          >
            {message.mode === "steer" ? t("chat.modeSteer") : t("chat.modeAfter")}
          </button>
          <Button variant="ghost" size="icon-xs" title={t("chat.removeQueued")} onClick={() => void api.removeQueued(message.id)}>
            <Undo2Icon />
          </Button>
        </>
      )}
      {message.delivery === "delivered" && message.mode && <span>{t("chat.delivered")}</span>}
      {message.delivery === "cancelled" && <span>{t("chat.cancelled")}</span>}
    </div>
  );
}

function SystemNote({ message }: { message: ChatMessage }) {
  const { t } = useTranslation();
  const branch = message.parts.find((p) => p.type === "branch");
  if (branch && branch.type === "branch") {
    return (
      <div className="my-3 flex justify-center">
        <button
          type="button"
          onClick={() => openProject(branch.projectId)}
          className="flex items-center gap-1.5 rounded-full border px-3 py-1 text-xs text-muted-foreground hover:bg-muted"
        >
          <GitBranchIcon className="size-3.5" />
          {branch.direction === "to"
            ? t("knowledge.branchedTo", { title: branch.title })
            : t("knowledge.branchedFrom", { title: branch.title === "general" ? t("project.general") : branch.title })}
        </button>
      </div>
    );
  }
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  return (
    <p className="mx-auto my-3 max-w-lg rounded-lg bg-muted px-3 py-2 text-center text-xs text-muted-foreground">
      {text === AGENT_HOP_LIMIT ? t("chat.hopLimit") : text}
    </p>
  );
}


// ---------------------------------------------------------------- timeline view (flat list, like common team chats)

function TimelineRow({
  message,
  agent,
  guest,
  continuation,
  activity,
  owner,
  agents,
  callResult = false,
}: {
  message: ChatMessage;
  agent: Agent | undefined;
  guest: boolean;
  continuation: boolean;
  activity: ProjectActivity | undefined;
  owner: Agent;
  agents: Agent[];
  /** Written answer inside a call transcript: small avatar like the spoken lines, marked as a result. */
  callResult?: boolean;
}) {
  const { t, i18n } = useTranslation();
  const server = useStore((s) => s.server);
  const profileName = useStore((s) => s.profile.name);
  const isUser = message.role === "user";
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  return (
    <div
      className={cn(
        "group/row relative -mx-3 flex rounded-lg px-3 hover:bg-muted/40",
        callResult ? "gap-2.5 py-1.5" : "gap-3",
        !callResult && (continuation ? "py-1" : "py-3"),
        message.delivery === "cancelled" && "opacity-60",
      )}
    >
      <div className={cn("shrink-0", callResult ? "w-6" : "w-[38px]")}>
        {callResult ? (
          <AgentAvatar agent={agent} className="size-6 text-[10px]" />
        ) : continuation ? (
          <time className="block pt-1 text-right text-[10px] text-muted-foreground tabular-nums opacity-0 group-hover/row:opacity-100">
            {formatTime(message.createdAt, i18n.language)}
          </time>
        ) : isUser ? (
          <UserAvatar className="size-[38px]" />
        ) : (
          <AgentAvatar agent={agent} className="size-[38px]" />
        )}
      </div>
      <div className={cn("grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)]", callResult ? "gap-0.5" : "gap-1.5")}>
        {callResult ? (
          <div className="flex flex-wrap items-baseline gap-1.5 text-xs text-muted-foreground">
            <span className="font-medium text-foreground">{agent?.name ?? "?"}</span>
            <span className="rounded bg-muted px-1.5 py-px text-[11px]">{t("chat.callResult")}</span>
            <time className="tabular-nums">{formatTime(message.createdAt, i18n.language)}</time>
            {message.model && <span className="text-muted-foreground/70">{modelDisplayName(message.model, server)}</span>}
          </div>
        ) : !continuation && (
          <div className="flex flex-wrap items-baseline gap-2 text-sm">
            <span className="font-medium">{isUser ? (profileName ?? t("chat.you")) : (agent?.name ?? "?")}</span>
            {guest && <span className="rounded bg-muted px-1.5 py-px text-[11px] text-muted-foreground">{t("chat.guest")}</span>}
            <time className="text-xs text-muted-foreground tabular-nums">{formatTime(message.createdAt, i18n.language)}</time>
            {message.role === "agent" && message.model && <span className="text-xs text-muted-foreground/70">{modelDisplayName(message.model, server)}</span>}
          </div>
        )}
        {isUser ? (
          <>
            <QuoteBlock message={message} />
            {text && (
              <p className={cn("chat-text whitespace-pre-wrap select-text [overflow-wrap:anywhere]", message.delivery === "cancelled" && "line-through")}>
                <MentionText text={text} agents={agents} />
              </p>
            )}
            <Attachments message={message} />
            <DeliveryState message={message} owner={owner} align="start" />
          </>
        ) : (
          <>
            <AgentParts message={message} agents={agents} />
            <Attachments message={message} />
            {message.streaming && <StatusLine message={message} activity={activity ?? "working"} />}
          </>
        )}
        <Reactions message={message} />
      </div>
    </div>
  );
}

function TimelinePending({ agent, activity, guest }: { agent: Agent | undefined; activity: ProjectActivity; guest: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="-mx-3 flex gap-3 px-3 py-3">
      <AgentAvatar agent={agent} className="size-[38px]" />
      <div className="grid min-w-0 flex-1 grid-cols-[minmax(0,1fr)] gap-1">
        <div className="flex items-baseline gap-2 text-sm">
          <span className="font-medium">{agent?.name ?? "?"}</span>
          {guest && <span className="rounded bg-muted px-1.5 py-px text-[11px] text-muted-foreground">{t("chat.guest")}</span>}
        </div>
        <StatusLine activity={activity} />
      </div>
    </div>
  );
}

// ---------------------------------------------------------------- bubble view

/** Chat look (like common messengers): the user on the right, agents on the left, each with an avatar. */
function UserBubble({ message, owner, agents, continuation }: { message: ChatMessage; owner: Agent; agents: Agent[]; continuation: boolean }) {
  const { i18n } = useTranslation();
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join("");
  return (
    <Message align="end" className={continuation ? "-mt-2" : undefined}>
      {/* Phone: no own avatar (like messengers), the bubble gets the width. */}
      <MessageAvatar className={cn("self-start overflow-visible rounded-none bg-transparent max-md:hidden", continuation && "invisible")}>
        <UserAvatar className="size-[38px]" />
      </MessageAvatar>
      <MessageContent className="gap-1.5">
        <div
          className={cn(
            "max-w-[75%] self-end rounded-2xl rounded-tr-md bg-primary px-3.5 py-2 text-primary-foreground max-md:max-w-[85%]",
            message.delivery === "queued" && "bg-primary/60",
            message.delivery === "cancelled" && "bg-muted text-muted-foreground line-through",
          )}
        >
          <Attachments message={message} className="mb-1.5 justify-end" />
          {message.quote && (
            <div className="mb-1.5">
              <QuoteBlock message={message} onPrimary />
            </div>
          )}
          {text && (
            <p className="chat-text whitespace-pre-wrap select-text [overflow-wrap:anywhere]">
              <MentionText text={text} agents={agents} />
            </p>
          )}
        </div>
        <Reactions message={message} className="justify-end self-end" />
        <div className="flex items-center justify-end gap-2 self-end px-1 text-[11px] text-muted-foreground">
          <DeliveryState message={message} owner={owner} align="end" />
          <span>{formatTime(message.createdAt, i18n.language)}</span>
        </div>
      </MessageContent>
    </Message>
  );
}

function BubbleHeader({ agent, guest, time, model }: { agent: Agent | undefined; guest: boolean; time?: number; model?: string | null }) {
  const { t, i18n } = useTranslation();
  const server = useStore((s) => s.server);
  return (
    <MessageHeader className="gap-2 px-0">
      <span className="text-foreground">{agent?.name ?? "?"}</span>
      {guest && <span className="rounded bg-muted px-1.5 py-px font-normal">{t("chat.guest")}</span>}
      {time !== undefined && <span className="font-normal">{formatTime(time, i18n.language)}</span>}
      {model && <span className="font-normal opacity-70">· {modelDisplayName(model, server)}</span>}
    </MessageHeader>
  );
}

function AgentBubble({
  message,
  agent,
  guest,
  activity,
  agents,
  continuation,
}: {
  message: ChatMessage;
  agent: Agent | undefined;
  guest: boolean;
  activity: ProjectActivity | undefined;
  agents: Agent[];
  continuation: boolean;
}) {
  const hasContent = message.parts.some((p) => p.type !== "text" || p.text.trim().length > 0);
  return (
    <Message className={continuation ? "-mt-2" : undefined}>
      <MessageAvatar className={cn("self-start overflow-visible rounded-none bg-transparent", continuation && "invisible")}>
        <AgentAvatar agent={agent} className="size-[38px]" />
      </MessageAvatar>
      <MessageContent className="gap-1.5">
        {!continuation && <BubbleHeader agent={agent} guest={guest} time={message.createdAt} model={message.model} />}
        {hasContent && (
          // Tool calls and cards stay inside the bubble, so one answer reads as one message.
          <div className="grid w-fit max-w-[85%] min-w-0 gap-2.5 rounded-2xl rounded-tl-md bg-muted/70 px-3.5 py-2.5 select-text max-md:max-w-full">
            <AgentParts message={message} agents={agents} />
          </div>
        )}
        <Attachments message={message} />
        {message.streaming && <StatusLine message={message} activity={activity ?? "working"} />}
        <Reactions message={message} />
      </MessageContent>
    </Message>
  );
}

function PendingBubble({ agent, activity, guest }: { agent: Agent | undefined; activity: ProjectActivity; guest: boolean }) {
  return (
    <Message>
      <MessageAvatar className="self-start overflow-visible rounded-none bg-transparent">
        <AgentAvatar agent={agent} className="size-[38px]" />
      </MessageAvatar>
      <MessageContent>
        <BubbleHeader agent={agent} guest={guest} />
        <StatusLine activity={activity} />
      </MessageContent>
    </Message>
  );
}

/** Animated dots plus a short word on what the agent is doing right now. */
function StatusLine({ message, activity }: { message?: ChatMessage; activity: ProjectActivity }) {
  const { t } = useTranslation();
  const last = message?.parts.at(-1);
  let label: string;
  if (activity === "waiting_approval") label = t("chat.status_waiting_approval");
  else if (activity === "starting") label = t("chat.status_starting");
  else if (activity === "queued") label = t("chat.status_queued");
  else if (activity === "offline") label = t("chat.status_offline");
  else if (last?.type === "tool" && last.status === "running") label = t("chat.status_tool", { tool: last.name });
  else if (last?.type === "text" && last.text.length > 0) label = t("chat.status_writing");
  else label = t("chat.status_working");
  return (
    <span className="flex items-center gap-2 py-1 text-xs text-muted-foreground" role="status">
      <span className="flex gap-1" aria-hidden>
        {[0, 1, 2].map((i) => (
          <span
            key={i}
            className="size-1.5 animate-bounce rounded-full bg-muted-foreground/70"
            style={{ animationDelay: `${i * 140}ms`, animationDuration: "1s" }}
          />
        ))}
      </span>
      <span className="truncate">{label}</span>
    </span>
  );
}

/** "From the voice call" above results the agent made during a call; opens the call. */
function CallResultChip({ sessionId }: { sessionId: string }) {
  const { t } = useTranslation();
  const openCall = useContext(OpenCallContext);
  return (
    <button
      type="button"
      onClick={() => openCall?.(sessionId)}
      className="mb-1 inline-flex w-fit items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs text-muted-foreground hover:bg-muted"
    >
      <AudioLinesIcon className="size-3.5" />
      {t("chat.fromCall")}
    </button>
  );
}

/** Files the agent wrote while working on a task from a call (opened like paths in its answers). */
function CallResultFiles({ files, open }: { files: string[]; open: ((path: string) => void) | null }) {
  const { t } = useTranslation();
  return (
    <div className="prose-chat grid gap-1 text-sm">
      <p className="m-0 text-muted-foreground">{t("chat.callFiles", { count: files.length })}</p>
      <ul className="m-0 grid list-none gap-0.5 p-0">
        {files.map((file) => {
          const path = filePath(file);
          return (
            <li key={file} className="truncate">
              {open && path ? (
                <FileLink path={path} open={open}>
                  <code>{file.split("/").pop()}</code>
                </FileLink>
              ) : (
                <code title={file}>{file.split("/").pop()}</code>
              )}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

/** A short label for a call's result in the call panel: its first line or its files. */
function resultLabel(message: ChatMessage): string {
  const text = message.parts.map((p) => (p.type === "text" ? p.text : "")).join(" ").replace(/[#*_`>]/g, "").trim();
  if (text) return text.split("\n")[0]!.slice(0, 120);
  const files = message.parts.flatMap((p) => (p.type === "call_result" ? p.files : []));
  const names = [...files.map((f) => f.split("/").pop() ?? f), ...message.attachments.map((a) => a.name)];
  return names.join(", ");
}
