import { useEffect, useState, type ReactNode } from "react";
import type { BackupStatus } from "@server/protocol.ts";
import { openExternal, pickFolder } from "@/lib/api";
import { formatTime } from "@/lib/format";
import { useTranslation } from "react-i18next";
import { IconArchive as ArchiveIcon, IconWaveform as AudioLinesIcon, IconBell as BellIcon, IconCircleCheck as CheckCircle2Icon, IconDeviceLaptop as LaptopIcon, IconRefresh as RefreshCwIcon, IconAdjustmentsHorizontal as SlidersHorizontalIcon, IconSparkles as SparklesIcon, IconUser as UserIcon, IconCircleX as XCircleIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@/components/ui/dialog";
import { SimpleSelect } from "@/components/simple-select";
import { AvatarPicker } from "@/components/agent-avatar";
import { Input } from "@/components/ui/input";
import { api, isWebApp, restartServer } from "@/lib/api";
import { openSettings, setShowTools, SETTINGS_PAGES, thisHostId, useStore, type SettingsPage } from "@/lib/store";
import { VoiceSettingsPage } from "@/components/voice-settings";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { Switch } from "@/components/ui/switch";
import { RUNTIME_LABEL, shortPath } from "@/lib/format";
import { LANGUAGE_KEY } from "@/i18n";
import { getTheme, setTheme, type ThemeChoice } from "@/lib/theme";
import { HostsSettings } from "@/components/hosts-settings";
import { AccessSettings } from "@/components/access-settings";
import { ComputerUseRights } from "@/components/computer-use-rights";
import { NotificationsSettings } from "@/components/notifications-settings";
import { SettingsCard, SettingsField } from "@/components/settings-field";
import { cn } from "@/lib/utils";
import { APP_VERSION, checkForUpdateNow, pendingUpdate, restartForUpdate, type UpdateCheck as UpdateCheckResult } from "@/lib/updates";

// Push notifications exist for the phone/browser app only.
const PAGES = SETTINGS_PAGES.filter((p) => p !== "notifications" || isWebApp());

const PAGE_ICON: Record<SettingsPage, ReactNode> = {
  profile: <UserIcon />,
  general: <SlidersHorizontalIcon />,
  notifications: <BellIcon />,
  runtimes: <SparklesIcon />,
  voice: <AudioLinesIcon />,
  hosts: <LaptopIcon />,
  backup: <ArchiveIcon />,
};

/** Settings; opened with openSettings(page) from anywhere, so a button can lead straight to its page. */
export function AppSettingsDialog() {
  const { t } = useTranslation();
  const requested = useStore((s) => s.settingsPage);
  const open = requested !== null;
  const onOpenChange = (next: boolean) => !next && openSettings(null);
  // The page stays when the dialog closes, so the closing animation does not jump.
  const [page, setPageState] = useState<SettingsPage>("general");
  useEffect(() => {
    if (requested) setPageState(requested);
  }, [requested]);
  const setPage = (p: SettingsPage) => openSettings(p);

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      {/* Phone: full screen, the sections as a row of tabs at the top instead of a sidebar. */}
      <DialogContent className="flex h-[min(680px,88vh)] gap-0 overflow-hidden p-0 sm:max-w-3xl max-md:top-0 max-md:h-dvh max-md:max-h-dvh max-md:w-screen max-md:max-w-none max-md:flex-col max-md:rounded-none max-md:pt-[env(safe-area-inset-top)] max-md:pb-[env(safe-area-inset-bottom)] max-md:[&>[data-slot=dialog-close]]:top-[calc(env(safe-area-inset-top)+0.625rem)]">
        <nav
          className="flex w-52 shrink-0 flex-col gap-0.5 border-r bg-muted/40 p-2 max-md:w-full max-md:gap-0 max-md:border-r-0 max-md:border-b max-md:px-0 max-md:pt-0"
          aria-label={t("settings.title")}
        >
          {/* Phone: title row with the close button, the sections as a swipeable row below it. */}
          <DialogTitle className="px-2 pt-2 pb-3 text-base max-md:flex max-md:h-12 max-md:items-center max-md:px-4 max-md:py-0 max-md:pr-14">
            {t("settings.title")}
          </DialogTitle>
          <div className="contents max-md:flex max-md:gap-1 max-md:overflow-x-auto max-md:px-2 max-md:[scrollbar-width:none] max-md:[&::-webkit-scrollbar]:hidden">
            {PAGES.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => setPage(p)}
                aria-current={page === p ? "page" : undefined}
                className={cn(
                  "flex items-center gap-2 rounded-md px-2 py-1.5 text-left text-sm whitespace-nowrap transition-colors [&_svg]:size-4 [&_svg]:shrink-0 max-md:shrink-0",
                  page === p ? "bg-background font-medium text-foreground shadow-xs" : "text-muted-foreground hover:bg-background/60 hover:text-foreground",
                )}
              >
                {PAGE_ICON[p]}
                {t(`settings.page_${p}`)}
              </button>
            ))}
          </div>
        </nav>
        <div className="min-w-0 flex-1 overflow-y-auto">
          <div className="grid gap-5 p-6 pr-10 max-md:p-4">
            <header className="grid gap-1">
              <h2 className="text-lg font-semibold">{t(`settings.page_${page}`)}</h2>
              <DialogDescription>{t(`settings.page_${page}_hint`)}</DialogDescription>
            </header>
            {page === "profile" && <ProfilePage />}
            {page === "general" && <GeneralPage />}
            {page === "notifications" && <NotificationsSettings />}
            {page === "runtimes" && <RuntimesPage open={open} />}
            {page === "voice" && <VoiceSettingsPage />}
            {page === "hosts" && <HostsSettings open={open} />}
            {page === "backup" && <BackupPage open={open} />}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}

function ProfilePage() {
  const { t } = useTranslation();
  const profile = useStore((s) => s.profile);
  const [name, setName] = useState(profile.name ?? "");
  const saveProfile = (patch: { name?: string | null; avatar?: string | null }) =>
    api.setProfile(patch).catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));
  return (
    <div className="grid gap-5">
      <SettingsField label={t("settings.profileAvatar")} hint={t("settings.profileAvatarHint")}>
        <AvatarPicker name={name} value={profile.avatar} onChange={(avatar) => void saveProfile({ avatar })} />
      </SettingsField>
      <SettingsField id="profile-name" label={t("settings.profileName")} hint={t("settings.profileNameHint")}>
        <Input
          id="profile-name"
          placeholder={t("settings.profileNamePlaceholder")}
          value={name}
          maxLength={60}
          onChange={(e) => setName(e.target.value)}
          onBlur={() => name.trim() !== (profile.name ?? "") && void saveProfile({ name: name.trim() || null })}
        />
      </SettingsField>
    </div>
  );
}

function GeneralPage() {
  const { t, i18n } = useTranslation();
  const server = useStore((s) => s.server);
  const [language, setLanguage] = useState<string | null>(localStorage.getItem(LANGUAGE_KEY));
  const [theme, setThemeState] = useState<ThemeChoice>(getTheme());
  const [busy, setBusy] = useState(false);
  const showTools = useStore((s) => s.showTools);
  const hubName = server?.hosts.find((h) => h.local)?.name ?? null;
  // Dev builds report "<version>-dev"; compare the plain version.
  const versionOrder = server ? compareVersions(APP_VERSION, server.version.replace(/-dev$/, "")) : 0;

  const changeLanguage = (value: string | null) => {
    setLanguage(value);
    if (value) localStorage.setItem(LANGUAGE_KEY, value);
    else localStorage.removeItem(LANGUAGE_KEY);
    const resolved = value ?? (navigator.language.toLowerCase().startsWith("de") ? "de" : "en");
    void i18n.changeLanguage(resolved);
    document.documentElement.lang = resolved;
    void api.setUiLanguage(resolved).catch(() => undefined);
  };

  const restart = async () => {
    setBusy(true);
    try {
      await restartServer();
      toast.success(t("settings.restarted"));
    } catch (error) {
      toast.error(t("errors.generic", { error: String(error) }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5">
      <SettingsField id="ui-language" label={t("settings.language")} hint={t("settings.languageHint")}>
        <SimpleSelect
          id="ui-language"
          value={language}
          onChange={changeLanguage}
          options={[
            { value: null, label: t("settings.languageSystem") },
            { value: "de", label: "Deutsch" },
            { value: "en", label: "English" },
          ]}
        />
      </SettingsField>
      <SettingsField id="ui-theme" label={t("settings.theme")}>
        <SimpleSelect
          id="ui-theme"
          value={theme}
          onChange={(value) => {
            const next = (value ?? "system") as ThemeChoice;
            setThemeState(next);
            setTheme(next);
          }}
          options={(["system", "light", "dark"] as const).map((v) => ({ value: v, label: t(`settings.theme_${v}`) }))}
        />
      </SettingsField>
      <SettingsField label={t("settings.chat")}>
        <label className="flex items-start gap-3 text-sm">
          <Switch className="mt-0.5" checked={showTools} onCheckedChange={setShowTools} />
          <span className="grid gap-0.5">
            {t("settings.showTools")}
            <span className="text-xs leading-relaxed text-muted-foreground">{t("settings.showToolsHint")}</span>
          </span>
        </label>
      </SettingsField>
      <SettingsCard title={t("settings.about")} description={t("settings.aboutHint")}>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 text-xs">
          <dt className="text-muted-foreground">{t("settings.appVersion")}</dt>
          <dd className="tabular-nums">{APP_VERSION}</dd>
          <dt className="text-muted-foreground">{hubName ? t("settings.hubVersionOn", { name: hubName }) : t("settings.hubVersion")}</dt>
          <dd className="tabular-nums">{server?.version}</dd>
          <dt className="text-muted-foreground">{t("settings.dataDir")}</dt>
          <dd className="truncate font-mono">{server ? shortPath(server.dataDir) : ""}</dd>
        </dl>
        {versionOrder !== 0 && (
          <p className="text-xs text-muted-foreground">
            {versionOrder > 0 ? t("settings.hubBehind", { name: hubName ?? t("settings.hubVersion") }) : t("settings.appBehind")}
          </p>
        )}
        {"__TAURI_INTERNALS__" in window && <UpdateCheck />}
        <div className="grid gap-1">
          <Button variant="outline" size="sm" className="w-fit" disabled={busy} onClick={() => void restart()}>
            {t("settings.restart")}
          </Button>
          <p className="text-xs text-muted-foreground">{t("settings.restartHint")}</p>
        </div>
      </SettingsCard>
    </div>
  );
}

/** Compares "1.2.10" with "1.2.9" numerically: > 0 when a is newer. */
function compareVersions(a: string, b: string): number {
  const pa = a.split(".").map(Number);
  const pb = b.split(".").map(Number);
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const d = (pa[i] || 0) - (pb[i] || 0);
    if (d) return d;
  }
  return 0;
}

/** Desktop app: the installed version waiting for a restart, or a manual check. */
function UpdateCheck() {
  const { t } = useTranslation();
  const [state, setState] = useState<UpdateCheckResult | { kind: "checking" } | null>(null);
  useEffect(() => {
    void pendingUpdate().then((version) => version && setState({ kind: "ready", version }));
  }, []);
  const check = async () => {
    setState({ kind: "checking" });
    setState(await checkForUpdateNow());
  };
  if (state?.kind === "ready") {
    return (
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
        <p className="text-xs">{t("settings.updateReady", { version: state.version })}</p>
        <Button size="sm" onClick={restartForUpdate}>
          {t("update.restart")}
        </Button>
      </div>
    );
  }
  const status =
    state?.kind === "current"
      ? t("settings.updateCurrent")
      : state?.kind === "busy"
        ? t("settings.updateBusy")
        : state?.kind === "failed"
          ? t("settings.updateFailed")
          : null;
  return (
    <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
      <Button variant="outline" size="sm" disabled={state?.kind === "checking"} onClick={() => void check()}>
        <RefreshCwIcon className={cn(state?.kind === "checking" && "animate-spin")} />
        {state?.kind === "checking" ? t("settings.updateChecking") : t("settings.updateCheck")}
      </Button>
      {status && (
        <p className={cn("text-xs", state?.kind === "failed" ? "text-destructive" : "text-muted-foreground")} role="status">
          {state?.kind === "current" && <CheckCircle2Icon className="mr-1 inline size-3.5 align-[-3px] text-emerald-600" />}
          {status}
        </p>
      )}
    </div>
  );
}

function RuntimesPage({ open }: { open: boolean }) {
  const { t } = useTranslation();
  const server = useStore((s) => s.server);
  const [busy, setBusy] = useState(false);
  const [trust, setTrust] = useState<Array<{ hostId: string; path: string; trusted: boolean }>>([]);
  const hostName = (id: string) => server?.hosts.find((h) => h.id === id)?.name ?? "?";
  const manyHosts = (server?.hosts.length ?? 0) > 1;
  const here = useStore((s) => thisHostId(s));
  const hostsHereFirst = [...(server?.hosts ?? [])].sort((a, b) => Number(b.id === here) - Number(a.id === here));
  const [toolsHostId, setToolsHostId] = useState<string | null>(null);
  const toolsHost = hostsHereFirst.find((h) => h.id === toolsHostId) ?? hostsHereFirst[0];

  useEffect(() => {
    if (open) void api.trust().then(setTrust).catch(() => undefined);
  }, [open]);

  const rescan = async () => {
    setBusy(true);
    try {
      await api.refreshRuntimes();
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const defaultMode = server?.defaultPermissionMode ?? "auto";
  const agents = useStore((s) => s.agents);
  const differing = agents.filter((a) => a.permissionMode !== defaultMode).length;
  const setDefault = async (mode: "ask" | "auto" | "bypass", applyToAll: boolean) => {
    try {
      await api.setDefaultPermission(mode, applyToAll);
      if (applyToAll) toast.success(t("settings.permissionApplied", { count: differing }));
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    }
  };

  return (
    <div className="grid gap-5">
      <SettingsField id="default-permission" label={t("settings.permissionDefault")} hint={t(`agent.permissionHint_${defaultMode}`)}>
        <SimpleSelect
          id="default-permission"
          value={defaultMode}
          onChange={(v) => v && void setDefault(v as "ask" | "auto" | "bypass", false)}
          options={(["ask", "auto", "bypass"] as const).map((v) => ({ value: v, label: t(`agent.permission_${v}`) }))}
        />
        <p className="text-xs text-muted-foreground">{t("settings.permissionDefaultHint")}</p>
        {differing > 0 && (
          <Button variant="outline" size="sm" className="w-fit" onClick={() => void setDefault(defaultMode, true)}>
            {t("settings.permissionApplyAll", { count: differing })}
          </Button>
        )}
      </SettingsField>
      <SettingsField
        label={t("settings.runtimesInstalled")}
        hint={t("settings.runtimesHint")}
        action={
          <Button variant="ghost" size="sm" disabled={busy} onClick={() => void rescan()}>
            <RefreshCwIcon className={busy ? "animate-spin" : ""} />
            {t("settings.rescan")}
          </Button>
        }
      >
        {/* Every computer has its own CLIs: one tab per computer, this one first. */}
        {(server?.hosts.length ?? 0) > 1 && (
          <Tabs value={toolsHost?.id ?? ""} onValueChange={(v) => setToolsHostId(String(v))}>
            <TabsList>
              {hostsHereFirst.map((host) => (
                <TabsTrigger key={host.id} value={host.id}>
                  {host.name}
                  {!host.online && <span className="text-muted-foreground">({t("hosts.offline")})</span>}
                </TabsTrigger>
              ))}
            </TabsList>
          </Tabs>
        )}
        <ul className="grid gap-1.5">
          {(toolsHost?.runtimes ?? []).map((r) => (
            <li key={r.kind} className="flex items-center gap-2 rounded-lg border px-3 py-2 text-sm">
              {r.available ? <CheckCircle2Icon className="size-4 text-emerald-600" /> : <XCircleIcon className="size-4 text-destructive" />}
              <span className="font-medium">{RUNTIME_LABEL[r.kind]}</span>
              <span className="text-muted-foreground">{r.available ? r.version : t("settings.notFound")}</span>
              <span className="ml-auto truncate text-xs text-muted-foreground">
                {r.available ? `${t("settings.models", { count: r.models.length })} · ${shortPath(r.path ?? "")}` : ""}
              </span>
            </li>
          ))}
        </ul>
        {toolsHost && <ComputerUseRights host={toolsHost} />}
      </SettingsField>
      <AccessSettings open={open} />
      <SettingsField label={t("trustSettings.title")} hint={t("trustSettings.hint")}>
        {trust.length === 0 ? (
          <p className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">{t("trustSettings.empty")}</p>
        ) : (
          <ul className="grid gap-1">
            {trust.map((entry) => (
              <li key={`${entry.hostId}:${entry.path}`} className="flex items-center gap-2 rounded-md border px-2 py-1 text-xs">
                {manyHosts && <span className="shrink-0 text-muted-foreground">{hostName(entry.hostId)}</span>}
                <span className="truncate font-mono">{shortPath(entry.path)}</span>
                <span className="ml-auto shrink-0 text-muted-foreground">
                  {entry.trusted ? t("trustSettings.trusted") : t("trustSettings.untrusted")}
                </span>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  title={t("trustSettings.forget")}
                  aria-label={t("trustSettings.forget")}
                  onClick={async () => {
                    await api.forgetTrust(entry.path, entry.hostId);
                    setTrust(await api.trust());
                  }}
                >
                  <XIcon />
                </Button>
              </li>
            ))}
          </ul>
        )}
      </SettingsField>
    </div>
  );
}

function BackupPage({ open }: { open: boolean }) {
  const { t, i18n } = useTranslation();
  const [backup, setBackup] = useState<BackupStatus | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (open) void api.backup().then(setBackup).catch(() => undefined);
  }, [open]);

  const backupNow = async () => {
    setBusy(true);
    try {
      const status = await api.runBackup();
      setBackup(status);
      if (status.lastError) toast.error(t("backup.failed", { error: status.lastError }));
      else toast.success(t("backup.done"));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5">
      <SettingsCard title={t("backup.status")} description={t("backup.hint", { days: backup?.keepDays ?? 14 })}>
        <p className="text-sm">
          {backup?.lastAt ? t("backup.last", { time: formatTime(backup.lastAt, i18n.language) }) : t("backup.never")}
        </p>
        {backup?.lastError && <p className="text-xs text-destructive">{t("backup.failed", { error: backup.lastError })}</p>}
        <Button variant="outline" size="sm" className="w-fit" disabled={busy} onClick={() => void backupNow()}>
          {t("backup.now")}
        </Button>
      </SettingsCard>
      <SettingsField label={t("backup.folder")} hint={t("backup.folderHint")}>
        <p className="truncate rounded-lg border px-3 py-2 font-mono text-xs">{backup ? shortPath(backup.dir) : "…"}</p>
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            size="sm"
            onClick={async () => {
              const dir = await pickFolder(t("backup.choose"));
              if (dir) setBackup(await api.setBackupDir(dir));
            }}
          >
            {t("backup.choose")}
          </Button>
          {backup && !backup.dir.endsWith("/Bustlebox/backups") && (
            <Button variant="ghost" size="sm" onClick={async () => setBackup(await api.setBackupDir(null))}>
              {t("backup.reset")}
            </Button>
          )}
          {backup && (
            <Button variant="ghost" size="sm" onClick={() => void openExternal(backup.dir).catch(() => undefined)}>
              {t("backup.open")}
            </Button>
          )}
        </div>
      </SettingsField>
    </div>
  );
}
