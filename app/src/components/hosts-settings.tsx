import { PhonePairing } from "@/components/phone-pairing";
import { useCallback, useEffect, useState } from "react";
import { Trans, useTranslation } from "react-i18next";
import { toast } from "sonner";
import { IconAlertTriangle as AlertTriangleIcon, IconCircle as CircleIcon, IconDeviceLaptop as LaptopIcon, IconLock as LockIcon, IconPlugConnected as PlugZapIcon, IconRefresh as RefreshCwIcon, IconServer as ServerIcon, IconDeviceMobile as SmartphoneIcon, IconX as XIcon } from "@tabler/icons-react";
import type { DeviceInfo, HubCandidate, TailscaleState } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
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
import { api, ApiError, claimPairing, joinHub, leaveHub, normalizeHubUrl, openExternal } from "@/lib/api";
import { thisHostId, useStore } from "@/lib/store";
import { formatTime } from "@/lib/format";
import { SettingsCard, SettingsField } from "@/components/settings-field";
import { cn } from "@/lib/utils";

/** "my-mini.tailnet.ts.net:47800" → "my-mini": the name people know from Tailscale. */
function machineOf(url: string | null | undefined): string {
  if (!url) return "";
  try {
    const host = new URL(url).hostname;
    return /^\d+\.\d+\.\d+\.\d+$/.test(host) ? host : host.split(".")[0]!;
  } catch {
    return url;
  }
}

const BADGE = "shrink-0 rounded bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground";

/** Settings page "Computers and devices" (concept 3.18). */
export function HostsSettings({ open }: { open: boolean }) {
  const { t, i18n } = useTranslation();
  const server = useStore((s) => s.server);
  const mode = useStore((s) => s.mode);
  const myHostId = useStore(thisHostId);
  const agents = useStore((s) => s.agents);
  const agentsOn = (hostId: string) => agents.filter((a) => a.hostId === hostId).length;
  const [devices, setDevices] = useState<DeviceInfo[]>([]);
  const [code, setCode] = useState<{ code: string; expiresAt: number } | null>(null);
  const [removing, setRemoving] = useState<DeviceInfo | null>(null);
  const [leaving, setLeaving] = useState(false);
  const [busy, setBusy] = useState(false);
  const remote = mode?.mode === "remote";
  const hubHost = server?.hosts.find((h) => h.local);
  const access = server?.remoteAccess;

  useEffect(() => {
    if (!open) return;
    void api.devices().then(setDevices).catch(() => undefined);
  }, [open, remote, server?.hosts]);

  // A shown code disappears when it expires.
  useEffect(() => {
    if (!code) return;
    const timer = setTimeout(() => setCode(null), Math.max(0, code.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [code]);

  const fail = (error: unknown) => toast.error(t("errors.generic", { error: (error as Error).message ?? String(error) }));

  const toggleRemote = async (enabled: boolean) => {
    setBusy(true);
    try {
      await api.setRemoteAccess(enabled);
      if (!enabled) setCode(null);
    } catch (error) {
      fail(error);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5">
      <Explainer />
      {!remote && <TailscaleCheck open={open} />}

      {/* Where this computer stands. */}
      {remote ? (
        <SettingsCard
          icon={<PlugZapIcon />}
          title={t("hosts.roleRemote", { hub: hubHost?.name ?? machineOf(mode?.hubUrl) })}
          description={t("hosts.roleRemoteHint")}
        >
          <SecureLine machine={machineOf(mode?.hubUrl)} address={mode?.hubUrl ?? ""} />
          <Button variant="outline" size="sm" className="w-fit" onClick={() => setLeaving(true)}>
            {t("hosts.leave")}
          </Button>
        </SettingsCard>
      ) : (
        <SettingsCard icon={<ServerIcon />} title={t("hosts.roleHub")} description={t("hosts.roleHubHint")} />
      )}

      <SettingsField label={t("hosts.computers")} hint={t("hosts.computersHint")}>
        <ul className="grid gap-1.5">
          {(server?.hosts ?? []).map((host) => {
            const device = devices.find((d) => d.hostId === host.id);
            return (
              <li key={host.id} className="flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-sm">
                {host.local ? <ServerIcon className="size-4 shrink-0 text-muted-foreground" /> : <LaptopIcon className="size-4 shrink-0 text-muted-foreground" />}
                <span className="truncate font-medium">{host.name}</span>
                {host.local && <span className={BADGE}>{t("hosts.badgeHub")}</span>}
                {/* The hub without agents is just the hub; another computer says it has none. */}
                {(!host.local || agentsOn(host.id) > 0) && <span className={BADGE}>{t("hosts.agentCount", { count: agentsOn(host.id) })}</span>}
                {host.id === myHostId && <span className="shrink-0 text-xs text-muted-foreground">{t("hosts.thisComputer")}</span>}
                <span className="ml-auto flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground">
                  <CircleIcon className={`size-2 ${host.online ? "fill-emerald-500 text-emerald-500" : "fill-muted-foreground/40 text-muted-foreground/40"}`} />
                  {host.online
                    ? t("hosts.online")
                    : host.lastSeenAt
                      ? t("hosts.lastSeen", { time: formatTime(host.lastSeenAt, i18n.language) })
                      : t("hosts.offline")}
                </span>
                {device && host.id !== myHostId && !device.current && (
                  <Button variant="ghost" size="icon-xs" title={t("hosts.removeDevice")} aria-label={t("hosts.removeDevice")} onClick={() => setRemoving(device)}>
                    <XIcon />
                  </Button>
                )}
              </li>
            );
          })}
          {devices
            .filter((d) => !d.hostId || !server?.hosts.some((h) => h.id === d.hostId))
            .map((device) => (
              <li key={device.id} className="flex min-w-0 items-center gap-2 rounded-lg border px-3 py-2 text-sm">
                <SmartphoneIcon className="size-4 shrink-0 text-muted-foreground" />
                <span className="truncate font-medium">{device.name}</span>
                <span className={BADGE}>{t("hosts.role_app")}</span>
                {device.current && <span className="shrink-0 text-xs text-muted-foreground">{t("hosts.thisDevice")}</span>}
                <span className="ml-auto shrink-0 text-xs text-muted-foreground">
                  {device.current ? "" : device.lastSeenAt ? t("hosts.lastSeen", { time: formatTime(device.lastSeenAt, i18n.language) }) : ""}
                </span>
                {!device.current && <Button variant="ghost" size="icon-xs" title={t("hosts.removeDevice")} aria-label={t("hosts.removeDevice")} onClick={() => setRemoving(device)}>
                  <XIcon />
                </Button>}
              </li>
            ))}
        </ul>
      </SettingsField>

      {!remote && (
        <>
          <SettingsCard icon={<SmartphoneIcon />} title={t("hosts.shareTitle")} description={t("hosts.shareHint")}>
            <label className="flex items-start gap-3 text-sm">
              <Switch className="mt-0.5" checked={!!access?.enabled} disabled={busy} onCheckedChange={(checked) => void toggleRemote(checked)} />
              <span className="grid gap-0.5">
                {t("hosts.remote")}
                <span className="text-xs text-muted-foreground">{t("hosts.remoteHint")}</span>
              </span>
            </label>
            {access?.enabled && access.listening && access.url && (
              <SecureLine machine={machineOf(access.url)} address={access.url} />
            )}
            {access?.enabled && access.error && (
              <p className="text-xs text-destructive">
                {access.error === "tailscale_unavailable" ? t("hosts.tailscaleMissing") : t("hosts.remoteError", { error: access.error })}
              </p>
            )}
            {access?.listening && (
              <div className="grid gap-2 border-t pt-3">
                {code ? (
                  <div className="grid gap-2">
                    <span className="text-xs font-medium">{t("hosts.pairCode")}</span>
                    <span className="font-mono text-2xl tracking-[0.3em] select-all">{code.code}</span>
                    <ol className="list-decimal space-y-0.5 pl-4 text-xs text-muted-foreground">
                      <li>{t("hosts.pairStep1")}</li>
                      <li>{t("hosts.pairStep2", { hub: hubHost?.name ?? machineOf(access.url) })}</li>
                      <li>{t("hosts.pairStep3")}</li>
                    </ol>
                    <p className="text-xs text-muted-foreground">
                      {t("hosts.pairValid", { time: formatTime(code.expiresAt, i18n.language) })}
                    </p>
                  </div>
                ) : (
                  <>
                    <Button variant="outline" size="sm" className="w-fit" onClick={() => void api.pairingCode().then(setCode).catch(fail)}>
                      {t("hosts.pair")}
                    </Button>
                    <p className="text-xs text-muted-foreground">{t("hosts.pairIntro")}</p>
                  </>
                )}
              </div>
            )}
          </SettingsCard>

          <JoinHub open={open} />
        </>
      )}

      <PhonePairing />

      <AlertDialog open={!!removing} onOpenChange={(o) => !o && setRemoving(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("hosts.removeDevice")}</AlertDialogTitle>
            <AlertDialogDescription>{t("hosts.removeConfirm", { name: removing?.name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("agent.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => removing && void api.removeDevice(removing.id).then(setDevices).catch(fail)}
            >
              {t("hosts.removeDevice")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <AlertDialog open={leaving} onOpenChange={setLeaving}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("hosts.leave")}</AlertDialogTitle>
            <AlertDialogDescription>{t("hosts.leaveConfirm")}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("agent.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void leaveHub().then(() => window.location.reload(), fail)}>
              {t("hosts.leave")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** The three words of this page in two sentences each. */
function Explainer() {
  const { t } = useTranslation();
  const items = [
    { icon: <ServerIcon />, title: t("hosts.explainHub"), text: t("hosts.explainHubText") },
    { icon: <LaptopIcon />, title: t("hosts.explainDevice"), text: t("hosts.explainDeviceText") },
  ];
  return (
    <div className="grid gap-3 rounded-xl bg-muted/50 p-4">
      <div className="grid gap-3 sm:grid-cols-2">
        {items.map((item) => (
          <div key={item.title} className="grid content-start gap-1">
            <span className="flex items-center gap-1.5 text-sm font-medium [&_svg]:size-4 [&_svg]:text-muted-foreground">
              {item.icon}
              {item.title}
            </span>
            <span className="text-xs leading-relaxed text-muted-foreground">{item.text}</span>
          </div>
        ))}
      </div>
      <p className="text-xs leading-relaxed text-muted-foreground">
        <Trans i18nKey="hosts.explainTailscale" components={{ b: <strong className="font-medium text-foreground" /> }} />
      </p>
    </div>
  );
}

const TAILSCALE_DOWNLOAD = "https://tailscale.com/download/mac";

/** Shown only when Tailscale is missing or not running: what is needed and where to get it. */
function TailscaleCheck({ open }: { open: boolean }) {
  const { t } = useTranslation();
  const [state, setState] = useState<TailscaleState | null>(null);
  const [checking, setChecking] = useState(false);
  const check = useCallback(async () => {
    setChecking(true);
    try {
      setState((await api.tailscale()).state);
    } catch {
      setState(null);
    } finally {
      setChecking(false);
    }
  }, []);
  useEffect(() => {
    if (open) void check();
  }, [open, check]);
  if (!state || state === "running") return null;
  return (
    <SettingsCard
      className="border-amber-500/40 bg-amber-500/5"
      icon={<AlertTriangleIcon className="text-amber-600" />}
      title={t(state === "missing" ? "hosts.tsMissingTitle" : "hosts.tsStoppedTitle")}
      description={t(state === "missing" ? "hosts.tsMissingText" : "hosts.tsStoppedText")}
    >
      <div className="flex flex-wrap gap-2">
        {state === "missing" && (
          <Button size="sm" onClick={() => void openExternal(TAILSCALE_DOWNLOAD).catch(() => undefined)}>
            {t("hosts.tsDownload")}
          </Button>
        )}
        <Button variant="outline" size="sm" disabled={checking} onClick={() => void check()}>
          <RefreshCwIcon className={checking ? "animate-spin" : ""} />
          {t("hosts.tsRecheck")}
        </Button>
      </div>
    </SettingsCard>
  );
}

/** How the connection runs, in words people trust: Tailscale name, encryption, technical address. */
function SecureLine({ machine, address }: { machine: string; address: string }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-1 rounded-lg border bg-muted/30 px-3 py-2">
      <span className="flex items-center gap-1.5 text-xs font-medium">
        <LockIcon className="size-3.5 text-emerald-600" />
        {t("hosts.secureVia", { machine })}
      </span>
      <span className="text-xs leading-relaxed text-muted-foreground">{t("hosts.secureHint")}</span>
      <span className="truncate font-mono text-[11px] text-muted-foreground">
        {t("hosts.technicalAddress")}: {address}
      </span>
    </div>
  );
}

/** "Connect to a hub": find or enter the hub, pair, optionally move this computer's data, switch over. */
function JoinHub({ open }: { open: boolean }) {
  const { t } = useTranslation();
  const server = useStore((s) => s.server);
  const hostName = server?.hosts.find((h) => h.local)?.name ?? "Mac";
  const [expanded, setExpanded] = useState(false);
  const [hubs, setHubs] = useState<HubCandidate[] | null>(null);
  const [searching, setSearching] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [manual, setManual] = useState(false);
  const [address, setAddress] = useState("");
  const [code, setCode] = useState("");
  const [migrate, setMigrate] = useState(true);
  const [step, setStep] = useState<"idle" | "connecting" | "moving">("idle");

  const search = useCallback(async () => {
    setSearching(true);
    try {
      const found = await api.discoverHubs();
      setHubs(found);
      setSelected((current) => current ?? found[0]?.url ?? null);
      if (found.length === 0) setManual(true);
    } catch {
      setHubs([]);
      setManual(true);
    } finally {
      setSearching(false);
    }
  }, []);

  useEffect(() => {
    if (open && expanded && hubs === null) void search();
  }, [open, expanded, hubs, search]);

  const target = manual ? address.trim() : selected;
  const codeReady = code.replace(/\W/g, "").length >= 8;

  const connect = async () => {
    if (!server || !target) return;
    let hubUrl: string;
    try {
      hubUrl = normalizeHubUrl(target);
    } catch {
      toast.error(t("hosts.err_unreachable"));
      return;
    }
    setStep("connecting");
    try {
      const { token } = await claimPairing(hubUrl, code, hostName, server.localHostId);
      if (migrate) {
        setStep("moving");
        const moved = await api.pushToHub({ hubUrl, token, hostId: server.localHostId, hostName });
        toast.success(t("hosts.joined", { agents: moved.agents, messages: moved.messages }));
      }
      await joinHub(hubUrl, token, server.localHostId);
      window.location.reload();
    } catch (error) {
      const status = error instanceof ApiError ? error.status : -1;
      const message =
        status === 0
          ? t("hosts.err_unreachable")
          : status === 401
            ? t("hosts.err_code")
            : status === 410
              ? t("hosts.err_expired")
              : status === 403
                ? t("hosts.err_forbidden")
                : t("errors.generic", { error: (error as Error).message ?? String(error) });
      toast.error(message);
      setStep("idle");
    }
  };

  if (!expanded) {
    return (
      <SettingsCard icon={<PlugZapIcon />} title={t("hosts.join")} description={t("hosts.joinHint")}>
        <Button variant="outline" size="sm" className="w-fit" onClick={() => setExpanded(true)}>
          {t("hosts.joinStart")}
        </Button>
      </SettingsCard>
    );
  }

  return (
    <SettingsCard icon={<PlugZapIcon />} title={t("hosts.join")} description={t("hosts.joinHint")}>
      <SettingsField
        label={t("hosts.hubLabel")}
        hint={manual ? t("hosts.addressHint") : t("hosts.hubPickHint")}
        action={
          <Button variant="ghost" size="sm" disabled={searching} onClick={() => void search()}>
            <RefreshCwIcon className={searching ? "animate-spin" : ""} />
            {t("hosts.searchAgain")}
          </Button>
        }
      >
        {searching && hubs === null ? (
          <p className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">{t("hosts.searching")}</p>
        ) : (
          <div className="grid gap-1.5" role="radiogroup" aria-label={t("hosts.hubLabel")}>
            {(hubs ?? []).map((hub) => {
              const active = !manual && selected === hub.url;
              return (
                <button
                  key={hub.url}
                  type="button"
                  role="radio"
                  aria-checked={active}
                  onClick={() => {
                    setManual(false);
                    setSelected(hub.url);
                  }}
                  className={cn(
                    "flex items-center gap-2 rounded-lg border px-3 py-2 text-left text-sm transition-colors",
                    active ? "border-primary ring-1 ring-primary" : "hover:bg-muted/50",
                  )}
                >
                  <ServerIcon className="size-4 text-muted-foreground" />
                  <span className="font-medium">{hub.name}</span>
                  <span className="text-xs text-muted-foreground">{t("hosts.inTailscaleAs", { machine: hub.machine })}</span>
                </button>
              );
            })}
            {hubs && hubs.length === 0 && (
              <p className="rounded-lg border border-dashed px-3 py-2 text-xs leading-relaxed text-muted-foreground">{t("hosts.noHubsFound")}</p>
            )}
            {manual ? (
              <Input
                id="hub-address"
                aria-label={t("hosts.address")}
                placeholder={t("hosts.addressPlaceholder")}
                value={address}
                onChange={(e) => setAddress(e.target.value)}
              />
            ) : (
              <Button variant="link" size="sm" className="h-auto w-fit p-0 text-xs" onClick={() => setManual(true)}>
                {t("hosts.enterManually")}
              </Button>
            )}
          </div>
        )}
      </SettingsField>

      <SettingsField id="pair-code" label={t("hosts.code")} hint={t("hosts.codeHint")}>
        <Input
          id="pair-code"
          placeholder="ABCD2345"
          className="font-mono tracking-widest uppercase"
          autoComplete="off"
          maxLength={12}
          value={code}
          onChange={(e) => setCode(e.target.value)}
        />
      </SettingsField>

      <label className="flex items-start gap-3 text-sm">
        <Switch className="mt-0.5" checked={migrate} onCheckedChange={setMigrate} />
        <span className="grid gap-0.5">
          {t("hosts.migrate")}
          <span className="text-xs leading-relaxed text-muted-foreground">{migrate ? t("hosts.migrateOn") : t("hosts.migrateOff")}</span>
        </span>
      </label>

      <div className="flex items-center gap-2">
        <Button size="sm" disabled={step !== "idle" || !target || !codeReady} onClick={() => void connect()}>
          {step === "connecting" ? t("hosts.connecting") : step === "moving" ? t("hosts.moving") : t("hosts.connect")}
        </Button>
        <Button variant="ghost" size="sm" disabled={step !== "idle"} onClick={() => setExpanded(false)}>
          {t("agent.cancel")}
        </Button>
      </div>
    </SettingsCard>
  );
}
