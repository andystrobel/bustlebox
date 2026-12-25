import { getCurrentWindow } from "@tauri-apps/api/window";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconRobot as BotIcon, IconLoader as LoaderIcon } from "@tabler/icons-react";
import { SidebarInset, SidebarProvider } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppSidebar } from "@/components/app-sidebar";
import { AgentView } from "@/components/agent-view";
import { SearchDialog } from "@/components/search-dialog";
import { NewAgentDialog, NewProjectDialog } from "@/components/dialogs";
import { AppSettingsDialog } from "@/components/app-settings-dialog";
import { CallView } from "@/components/voice/call-view";
import { openSettings, start, useStore } from "@/lib/store";
import { isUnread } from "@/lib/format";
import { installWindowDrag } from "@/lib/window-drag";
import { installDeepLinks } from "@/lib/deep-link";
import { announceUpdatedVersion, installUpdateNotice, restartForUpdate, watchPendingUpdate } from "@/lib/updates";
import { PairScreen } from "@/components/pair-screen";
import { ResizeHandle, useStoredWidth } from "@/components/resize-handle";
import { startupState } from "@/lib/api";

export function App() {
  const { t } = useTranslation();
  const ready = useStore((s) => s.ready);
  const needsPairing = useStore((s) => s.needsPairing);
  const error = useStore((s) => s.error);
  const connection = useStore((s) => s.connection);
  const agent = useStore((s) => s.agents.find((a) => a.id === s.selection.agentId));
  const hasAgents = useStore((s) => s.agents.length > 0);
  const [searchOpen, setSearchOpen] = useState(false);
  const [newAgentOpen, setNewAgentOpen] = useState(false);
  const [newProjectFor, setNewProjectFor] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [startup, setStartup] = useState<"update" | "hub" | "start">("start");

  useEffect(() => {
    void startupState().then(setStartup);
  }, []);

  useEffect(() => {
    let stop: (() => void) | undefined;
    let cancelled = false;
    void start().then((s) => {
      if (cancelled) s();
      else stop = s;
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [attempt]);

  useEffect(() => installWindowDrag(), []);
  // Links clicked in other apps: open once the projects are loaded (ready).
  useEffect(() => (ready ? installDeepLinks() : undefined), [ready]);
  useEffect(() => (ready ? installUpdateNotice() : undefined), [ready]);
  useEffect(() => void (ready && announceUpdatedVersion()), [ready]);
  // Stuck on the error screen: offer an update that is already installed (often the cause).
  const [stuckUpdate, setStuckUpdate] = useState<string | null>(null);
  useEffect(() => (!ready && error ? watchPendingUpdate(setStuckUpdate) : undefined), [ready, error]);
  const [sidebarWidth, setSidebarWidth, resetSidebarWidth] = useStoredWidth("bustlebox.sidebarWidth", 256, 200, 480);

  // Dock badge: how many projects have unread messages (macOS shows nothing for 0).
  const unreadCount = useStore((s) => s.projects.filter((tp) => tp.status === "active" && isUnread(tp)).length);
  useEffect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    void getCurrentWindow()
      .setBadgeCount(unreadCount > 0 ? unreadCount : undefined)
      .catch(() => undefined);
  }, [unreadCount]);

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "k" && (event.metaKey || event.ctrlKey)) {
        event.preventDefault();
        setSearchOpen((o) => !o);
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);

  if (needsPairing) return <PairScreen />;

  if (!ready) {
    return (
      <div className="flex h-screen flex-col items-center justify-center gap-3 text-sm text-muted-foreground" data-drag>
        {error ? (
          <>
            <p>{t("connection.failed")}</p>
            <p className="max-w-md text-center text-xs">{error}</p>
            {stuckUpdate && <p className="max-w-md text-center text-xs">{t("connection.updateReady")}</p>}
            <div className="flex gap-2">
              {stuckUpdate && (
                <Button size="sm" onClick={restartForUpdate}>
                  {t("connection.updateRestart")}
                </Button>
              )}
              <Button variant="outline" size="sm" onClick={() => setAttempt((a) => a + 1)}>
                {t("connection.retry")}
              </Button>
            </div>
          </>
        ) : (
          <>
            <LoaderIcon className="size-5 animate-spin" />
            <p>{t(startup === "update" ? "connection.updating" : startup === "hub" ? "connection.connectingHub" : "connection.connecting")}</p>
            {startup === "update" && <p className="text-xs">{t("connection.updatingHint")}</p>}
          </>
        )}
      </div>
    );
  }

  return (
    <TooltipProvider>
      <SidebarProvider className="h-screen" style={{ "--sidebar-width": `${sidebarWidth}px` } as React.CSSProperties}>
        {/* Drag the sidebar's right edge; remembered on this computer. */}
        <ResizeHandle
          edge="right"
          width={sidebarWidth}
          onWidth={setSidebarWidth}
          onReset={resetSidebarWidth}
          label={t("app.resizeSidebar")}
          className="fixed top-0 h-screen max-md:hidden"
          style={{ left: sidebarWidth - 4 }}
        />
        <AppSidebar
          onSearch={() => setSearchOpen(true)}
          onNewAgent={() => setNewAgentOpen(true)}
          onNewProject={(agentId) => setNewProjectFor(agentId)}
          onSettings={() => openSettings("general")}
        />
        <SidebarInset className="min-h-0 overflow-hidden">
          {connection === "closed" && (
            <div className="border-b bg-amber-500/10 px-4 py-1.5 text-center text-xs text-amber-700 dark:text-amber-400">
              {t("connection.closed")}
            </div>
          )}
          {agent ? (
            <AgentView key={agent.id} agent={agent} />
          ) : (
            <Welcome onCreate={() => setNewAgentOpen(true)} hasAgents={hasAgents} />
          )}
        </SidebarInset>
      </SidebarProvider>
      <SearchDialog open={searchOpen} onOpenChange={setSearchOpen} />
      <NewAgentDialog open={newAgentOpen} onOpenChange={setNewAgentOpen} />
      <NewProjectDialog agentId={newProjectFor} onOpenChange={(open) => !open && setNewProjectFor(null)} />
      <AppSettingsDialog />
      <CallView />
      <Toaster position="bottom-right" />
    </TooltipProvider>
  );
}

function Welcome({ onCreate, hasAgents }: { onCreate: () => void; hasAgents: boolean }) {
  const { t } = useTranslation();
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center" data-drag>
      <BotIcon className="size-10 text-muted-foreground" />
      <h1 className="text-lg font-medium">{t("welcome.title")}</h1>
      <p className="max-w-md text-sm text-muted-foreground">{t("welcome.body")}</p>
      {!hasAgents && <Button onClick={onCreate}>{t("welcome.cta")}</Button>}
    </div>
  );
}
