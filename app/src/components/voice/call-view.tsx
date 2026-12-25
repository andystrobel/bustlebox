import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { IconBadgeCc as CaptionsIcon, IconMicrophone as MicIcon, IconMicrophoneOff as MicOffIcon, IconPhoneOff as AudioLinesOffIcon, IconArrowsMaximize as Maximize2Icon, IconArrowsMinimize as Minimize2Icon, IconSettings as SettingsIcon, IconVolume as Volume2Icon, IconVolumeOff as VolumeXIcon, IconX as XIcon } from "@tabler/icons-react";
import { AgentAvatar } from "@/components/agent-avatar";
import { Button } from "@/components/ui/button";
import { closeCall, openSettings, select, useStore } from "@/lib/store";
import { isTauri, openExternal } from "@/lib/api";
import { useIsMobile } from "@/hooks/use-mobile";
import type { CallSnapshot, VoiceCall } from "@/lib/voice-call";
import { cn } from "@/lib/utils";

const CAPTIONS_KEY = "bustlebox.voiceCaptions";
/** System Settings → Privacy & Security → Microphone (desktop app). */
export const MIC_SETTINGS = "x-apple.systempreferences:com.apple.preference.security?Privacy_Microphone";

/** The error text; a denied microphone is explained for the desktop app or the browser. */
function errorText(t: TFunction, error: string): string {
  if (error === "mic_denied" && isTauri()) return t("call.error_mic_denied_app");
  return t(`call.error_${error}`, { defaultValue: t("call.error_generic") });
}
/** Errors the settings can fix. */
const SETTINGS_ERRORS = new Set(["voice_disabled", "voice_not_configured", "provider_invalid", "provider_quota"]);

/**
 * A call with an agent (docs/voice.md). On the computer a small card that floats over the app
 * (so the chat stays visible while the agent works), movable to any corner and expandable to
 * the full screen; on the phone the full screen, which can shrink to a pill at the top.
 */
export function CallView() {
  const call = useStore((s) => s.call);
  if (!call) return null;
  return <CallScreen key={call.session?.id ?? call.projectId} call={call} />;
}

const CORNER_KEY = "bustlebox.callCorner";
type Corner = "tl" | "tr" | "bl" | "br";

function CallScreen({ call }: { call: VoiceCall }) {
  const { t } = useTranslation();
  const snap = useSyncExternalStore(call.subscribe, call.snapshot);
  const agent = useStore((s) => s.agents.find((a) => a.id === call.agentId));
  const agentActivity = useStore((s) => s.projects.find((p) => p.id === call.projectId)?.agentActivity[call.agentId]);
  const inProject = useStore((s) => s.selection.projectId === call.projectId);
  const [captions, setCaptions] = useState(() => localStorage.getItem(CAPTIONS_KEY) === "1");
  const mobile = useIsMobile();
  // Computer: card first, full screen on demand. Phone: full screen first, pill on demand.
  const [expanded, setExpanded] = useState(false);
  const [shrunk, setShrunk] = useState(false);
  const now = useNow(snap.startedAt !== null && snap.status !== "ended" && snap.status !== "error");
  const live = snap.status !== "ended" && snap.status !== "error";
  const working = agentActivity === "working" || agentActivity === "starting" || agentActivity === "waiting_approval";
  const deciding = agentActivity === "waiting_approval";
  const notice = useResultNotice(call);

  // Phone web app: the browser stops the microphone in the background. End the call
  // cleanly instead of leaving a silent, hanging one (the screen says why).
  useEffect(() => {
    const coarse = window.matchMedia("(pointer: coarse)").matches;
    if (!coarse) return;
    const onHide = () => document.hidden && call.endBecause("backgrounded");
    document.addEventListener("visibilitychange", onHide);
    return () => document.removeEventListener("visibilitychange", onHide);
  }, [call]);

  // A normal hang-up closes the screen after the closing tone.
  useEffect(() => {
    if (snap.status !== "ended") return;
    const timer = window.setTimeout(closeCall, 900);
    return () => window.clearTimeout(timer);
  }, [snap.status]);

  // An error is read in the full view on the phone (the pill has no room for it).
  useEffect(() => {
    if (snap.status === "error") setShrunk(false);
  }, [snap.status]);

  const shown = displayStatus(snap, working);
  const duration = snap.startedAt ? formatDuration(now - snap.startedAt) : null;
  const statusLine = `${t(`call.status_${shown}`)}${duration && live ? ` · ${duration}` : ""}`;
  const openChat = () => select({ agentId: call.agentId, projectId: call.projectId, tab: "chat" });
  const toggleCaptions = () => {
    localStorage.setItem(CAPTIONS_KEY, captions ? "0" : "1");
    setCaptions(!captions);
  };

  if (mobile && shrunk && live) {
    return (
      <button
        type="button"
        onClick={() => setShrunk(false)}
        aria-label={t("call.expand")}
        className="fixed top-[calc(env(safe-area-inset-top)+0.5rem)] left-1/2 z-50 flex max-w-[calc(100vw-2rem)] -translate-x-1/2 items-center gap-2 rounded-full bg-red-500 py-1.5 pr-3 pl-1.5 text-sm font-medium text-white shadow-lg"
      >
        <AgentAvatar agent={agent} className="size-6 text-[11px]" />
        <span className="truncate tabular-nums">
          {agent?.name} · {statusLine}
        </span>
      </button>
    );
  }

  if (!mobile && !expanded) {
    return (
      <CallCard
        title={t("call.title", { name: agent?.name ?? "" })}
        header={
          <>
            <div className="relative grid shrink-0 place-items-center p-1.5">
              <StatusRing status={shown} level={snap.level} small />
              <AgentAvatar agent={agent} className="size-12 text-lg" />
            </div>
            <div className="grid min-w-0 flex-1 gap-1">
              {inProject ? (
                <span className="truncate font-semibold">{agent?.name}</span>
              ) : (
                <button type="button" onClick={openChat} title={t("call.openChat")} className="truncate text-left font-semibold hover:underline">
                  {agent?.name}
                </button>
              )}
              <span className="truncate text-xs text-muted-foreground tabular-nums" aria-live="polite">
                {statusLine}
              </span>
            </div>
            <Button variant="ghost" size="icon" className="size-8 shrink-0" title={t("call.expand")} onClick={() => setExpanded(true)}>
              <Maximize2Icon />
            </Button>
          </>
        }
      >
        {notice && (
          <button
            type="button"
            onClick={openChat}
            className="truncate rounded-md bg-emerald-500/10 px-2.5 py-2 text-left text-sm text-emerald-700 dark:text-emerald-400"
            aria-live="polite"
          >
            {t("call.newInChat", { what: notice })}
          </button>
        )}
        {deciding && live && (
          <div className="grid gap-2 rounded-md bg-sky-500/10 p-2.5 text-sm">
            <p>{t("call.approvalWaiting")}</p>
            {!inProject && (
              <Button variant="outline" size="sm" onClick={openChat}>
                {t("call.openChat")}
              </Button>
            )}
          </div>
        )}
        {snap.status === "error" && snap.error && (
          <div className="grid gap-2 text-sm leading-relaxed">
            <p>{errorText(t, snap.error)}</p>
            {snap.error === "mic_denied" && isTauri() && (
              <Button variant="outline" size="sm" onClick={() => void openExternal(MIC_SETTINGS)}>
                <SettingsIcon />
                {t("call.openMicSettings")}
              </Button>
            )}
            {SETTINGS_ERRORS.has(snap.error) && (
              <Button variant="outline" size="sm" onClick={() => (closeCall(), openSettings("voice"))}>
                <SettingsIcon />
                {t("call.openSettings")}
              </Button>
            )}
          </div>
        )}
        {captions && live && snap.caption?.text && (
          <p
            className={cn("text-sm leading-snug line-clamp-2", snap.caption.speaker === "user" ? "text-muted-foreground" : "text-foreground")}
            aria-live="polite"
          >
            {snap.caption.text}
          </p>
        )}
        {live ? (
          <div className="flex items-center justify-between">
            <RoundButton small label={snap.muted ? t("call.unmute") : t("call.mute")} active={snap.muted} onClick={() => call.setMuted(!snap.muted)}>
              {snap.muted ? <MicOffIcon /> : <MicIcon />}
            </RoundButton>
            <RoundButton small label={captions ? t("call.captionsOff") : t("call.captionsOn")} active={captions} onClick={toggleCaptions}>
              <CaptionsIcon />
            </RoundButton>
            <RoundButton small label={snap.soundOff ? t("call.soundOn") : t("call.soundOff")} active={snap.soundOff} onClick={() => call.setSoundOff(!snap.soundOff)}>
              {snap.soundOff ? <VolumeXIcon /> : <Volume2Icon />}
            </RoundButton>
            <HangUpButton small label={t("call.hangUp")} onClick={() => call.hangUp()} />
          </div>
        ) : (
          <Button variant="outline" size="sm" onClick={closeCall}>
            {t("call.close")}
          </Button>
        )}
      </CallCard>
    );
  }

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={t("call.title", { name: agent?.name ?? "" })}
      className="fixed inset-0 z-50 flex flex-col items-center bg-background/95 pt-[env(safe-area-inset-top)] pb-[max(env(safe-area-inset-bottom),1.5rem)] backdrop-blur-xl"
    >
      <div className="flex w-full justify-end p-3">
        {live ? (
          <Button
            variant="ghost"
            size="icon"
            title={t("call.minimize")}
            onClick={() => (mobile ? setShrunk(true) : setExpanded(false))}
          >
            <Minimize2Icon />
          </Button>
        ) : (
          <Button variant="ghost" size="icon" title={t("call.close")} onClick={closeCall}>
            <XIcon />
          </Button>
        )}
      </div>

      <div className="flex flex-1 flex-col items-center justify-center gap-6 px-6">
        <div className="relative grid place-items-center">
          <StatusRing status={shown} level={snap.level} />
          <AgentAvatar agent={agent} className="size-36 text-5xl" />
        </div>
        <div className="mt-7 grid gap-1.5 text-center">
          <h2 className="text-2xl font-semibold">{agent?.name}</h2>
          <p className="text-sm text-muted-foreground tabular-nums" aria-live="polite">
            {statusLine}
          </p>
          {deciding && live && <p className="text-sm text-sky-600 dark:text-sky-400">{t("call.approvalWaiting")}</p>}
          {notice && (
            <p className="max-w-sm truncate text-sm text-emerald-700 dark:text-emerald-400" aria-live="polite">
              {t("call.newInChat", { what: notice })}
            </p>
          )}
        </div>
        {snap.status === "error" && snap.error && (
          <div className="grid max-w-sm justify-items-center gap-3 text-center">
            <p className="text-sm leading-relaxed">{errorText(t, snap.error)}</p>
            {snap.error === "mic_denied" && isTauri() && (
              <Button variant="outline" size="sm" onClick={() => void openExternal(MIC_SETTINGS)}>
                <SettingsIcon />
                {t("call.openMicSettings")}
              </Button>
            )}
            {SETTINGS_ERRORS.has(snap.error) && (
              <Button variant="outline" size="sm" onClick={() => (closeCall(), openSettings("voice"))}>
                <SettingsIcon />
                {t("call.openSettings")}
              </Button>
            )}
          </div>
        )}
        {captions && live && (
          <p
            className={cn(
              "min-h-[4.5rem] max-w-md text-center text-base leading-relaxed text-balance line-clamp-3",
              snap.caption?.speaker === "user" ? "text-muted-foreground" : "text-foreground",
            )}
            aria-live="polite"
          >
            {snap.caption?.text}
          </p>
        )}
      </div>

      {live ? (
        <div className="flex items-center gap-5">
          <RoundButton label={snap.muted ? t("call.unmute") : t("call.mute")} active={snap.muted} onClick={() => call.setMuted(!snap.muted)}>
            {snap.muted ? <MicOffIcon /> : <MicIcon />}
          </RoundButton>
          <RoundButton label={captions ? t("call.captionsOff") : t("call.captionsOn")} active={captions} onClick={toggleCaptions}>
            <CaptionsIcon />
          </RoundButton>
          <RoundButton label={snap.soundOff ? t("call.soundOn") : t("call.soundOff")} active={snap.soundOff} onClick={() => call.setSoundOff(!snap.soundOff)}>
            {snap.soundOff ? <VolumeXIcon /> : <Volume2Icon />}
          </RoundButton>
          <HangUpButton label={t("call.hangUp")} onClick={() => call.hangUp()} />
        </div>
      ) : (
        <Button variant="outline" onClick={closeCall}>
          {t("call.close")}
        </Button>
      )}
    </div>
  );
}

type Shown = "connecting" | "listening" | "hearing" | "thinking" | "speaking" | "working" | "ended" | "error";

function displayStatus(snap: CallSnapshot, working: boolean): Shown {
  // While the voice waits or thinks, show that the agent works in the background. Only the
  // voice speaking or hearing the user takes precedence over the agent's work.
  if ((snap.status === "listening" || snap.status === "thinking") && working) return "working";
  return snap.status;
}

/** Same outline as the avatar mask (assets/avatar-squircle.svg), so the ring has the avatar's shape. */
const SQUIRCLE = "M 50 0 C 93 0 100 7 100 50 C 100 93 93 100 50 100 C 7 100 0 93 0 50 C 0 7 7 0 50 0 Z";
/** About 2 px at the ring's size (11.5rem across 104 units). */
const RING_STROKE = 1.15;

/** The ring around the avatar tells what happens: listening, hearing you, thinking, speaking, agent working. */
function StatusRing({ status, level, small = false }: { status: Shown; level: number; small?: boolean }) {
  // Gentle: the ring must not reach the name below.
  const scale = status === "speaking" || status === "hearing" ? 1 + level * (small ? 0.12 : 0.07) : 1;
  // Thinking and working: a segment travels along the outline (instead of a spinning circle).
  const moving = status === "thinking" || status === "working";
  const color = cn(
    status === "connecting" && "call-ring-breathe text-muted-foreground/30",
    status === "listening" && "call-ring-breathe text-muted-foreground/25",
    status === "hearing" && "text-emerald-500/70",
    status === "thinking" && "text-foreground/60",
    status === "speaking" && "text-foreground/50",
    status === "working" && "text-amber-500",
    (status === "ended" || status === "error") && "text-muted-foreground/15",
  );
  return (
    <span aria-hidden className="pointer-events-none absolute inset-0 grid place-items-center">
      <svg
        viewBox="-2 -2 104 104"
        className={cn("call-ring absolute overflow-visible transition-[transform,color,opacity] duration-150", small ? "size-[3.85rem]" : "size-[11.5rem]", color)}
        style={{ transform: `scale(${scale})` }}
      >
        <path d={SQUIRCLE} fill="none" stroke="currentColor" strokeWidth={small ? RING_STROKE * 2.6 : RING_STROKE} opacity={moving ? 0.2 : 1} />
        {moving && (
          <path
            d={SQUIRCLE}
            className="call-ring-travel"
            fill="none"
            stroke="currentColor"
            strokeWidth={small ? RING_STROKE * 2.6 : RING_STROKE}
            strokeLinecap="round"
            pathLength={100}
            strokeDasharray="28 72"
          />
        )}
      </svg>
    </span>
  );
}

function RoundButton({ label, active, onClick, children, small = false }: { label: string; active: boolean; onClick: () => void; children: React.ReactNode; small?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      aria-pressed={active}
      onClick={onClick}
      className={cn(
        "grid place-items-center rounded-full border transition-colors focus-visible:ring-4 focus-visible:ring-ring/30 focus-visible:outline-none",
        small ? "size-10 [&_svg]:size-4" : "size-12 [&_svg]:size-5",
        active ? "border-foreground bg-foreground text-background" : "bg-background hover:bg-muted",
      )}
    >
      {children}
    </button>
  );
}

function HangUpButton({ label, onClick, small = false }: { label: string; onClick: () => void; small?: boolean }) {
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      onClick={onClick}
      className={cn(
        "grid place-items-center rounded-full bg-red-500 text-white shadow-lg transition-colors hover:bg-red-600 focus-visible:ring-4 focus-visible:ring-red-500/30 focus-visible:outline-none",
        small ? "size-10 [&_svg]:size-4" : "size-16 [&_svg]:size-6",
      )}
    >
      <AudioLinesOffIcon />
    </button>
  );
}

/**
 * The floating call card: drag it by its header anywhere; on release it settles in the nearest
 * corner (remembered). It keeps clear of the chat's header and input.
 */
function CallCard({ title, header, children }: { title: string; header: React.ReactNode; children: React.ReactNode }) {
  const [corner, setCorner] = useState<Corner>(() => {
    const stored = localStorage.getItem(CORNER_KEY);
    return stored === "tl" || stored === "tr" || stored === "bl" || stored === "br" ? stored : "tr";
  });
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const start = useRef<{ px: number; py: number; left: number; top: number } | null>(null);
  const ref = useRef<HTMLDivElement>(null);

  const onPointerDown = (e: React.PointerEvent) => {
    if (e.button !== 0 || (e.target as HTMLElement).closest("button")) return;
    const box = ref.current?.getBoundingClientRect();
    if (!box) return;
    start.current = { px: e.clientX, py: e.clientY, left: box.left, top: box.top };
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  };
  const onPointerMove = (e: React.PointerEvent) => {
    const s = start.current;
    if (!s) return;
    const dx = e.clientX - s.px;
    const dy = e.clientY - s.py;
    if (!drag && Math.hypot(dx, dy) < 4) return;
    const box = ref.current!.getBoundingClientRect();
    setDrag({
      x: Math.min(Math.max(0, s.left + dx), window.innerWidth - box.width),
      y: Math.min(Math.max(0, s.top + dy), window.innerHeight - box.height),
    });
  };
  const onPointerUp = () => {
    start.current = null;
    if (!drag) return;
    const box = ref.current!.getBoundingClientRect();
    const next: Corner = `${box.top + box.height / 2 < window.innerHeight / 2 ? "t" : "b"}${box.left + box.width / 2 < window.innerWidth / 2 ? "l" : "r"}`;
    localStorage.setItem(CORNER_KEY, next);
    setCorner(next);
    setDrag(null);
  };

  return (
    <div
      ref={ref}
      role="dialog"
      aria-label={title}
      className={cn(
        "fixed z-50 grid w-[340px] gap-6 rounded-2xl border bg-background/95 p-6 shadow-2xl backdrop-blur-xl",
        !drag && "transition-[top,left,right,bottom] duration-200",
        !drag && corner[0] === "t" && "top-16",
        !drag && corner[0] === "b" && "bottom-28",
        !drag && corner[1] === "l" && "left-4",
        !drag && corner[1] === "r" && "right-4",
      )}
      style={drag ? { left: drag.x, top: drag.y } : undefined}
    >
      <div
        className={cn("flex touch-none items-center gap-5 select-none", drag ? "cursor-grabbing" : "cursor-grab")}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        {header}
      </div>
      {children}
    </div>
  );
}

function useNow(running: boolean): number {
  const [now, setNow] = useState(Date.now());
  useEffect(() => {
    if (!running) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [running]);
  return now;
}

function formatDuration(ms: number): string {
  const s = Math.max(0, Math.floor(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

const NO_SUBSCRIBE = () => () => {};

/** Whether a call with this agent is running (for the red badge at its avatar in the sidebar). */
export function useInCall(agentId: string): boolean {
  const call = useStore((s) => (s.call?.agentId === agentId ? s.call : null));
  const status = useSyncExternalStore(call ? call.subscribe : NO_SUBSCRIBE, () => call?.snapshot().status ?? null);
  return status !== null && status !== "ended" && status !== "error";
}

const NO_MESSAGES: never[] = [];
/** How long "New in the chat: …" stays in the call. */
const NOTICE_MS = 8000;

/** What the agent just put into the chat from this call (a file name or the text's first line), for a few seconds. */
function useResultNotice(call: VoiceCall): string | null {
  const sessionId = call.session?.id ?? null;
  const messages = useStore((s) => s.messages[call.projectId] ?? NO_MESSAGES);
  const latest = sessionId ? messages.findLast((m) => m.parts.some((p) => p.type === "call_result" && p.sessionId === sessionId)) : undefined;
  const label = latest ? resultName(latest) : null;
  const [shown, setShown] = useState<string | null>(null);
  useEffect(() => {
    if (!label) return;
    setShown(label);
    const timer = window.setTimeout(() => setShown(null), NOTICE_MS);
    return () => window.clearTimeout(timer);
  }, [label]);
  return shown;
}

function resultName(message: { parts: Array<{ type: string; text?: string; files?: string[] }>; attachments: Array<{ name: string }> }): string {
  const files = message.parts.flatMap((p) => (p.type === "call_result" ? (p.files ?? []) : []));
  const names = [...message.attachments.map((a) => a.name), ...files.map((f) => f.split("/").pop() ?? f)];
  if (names.length > 0) return names.at(-1)!;
  const text = message.parts.map((p) => (p.type === "text" ? (p.text ?? "") : "")).join(" ").replace(/[#*_`>]/g, "").trim();
  return text.split("\n")[0]!.slice(0, 60);
}
