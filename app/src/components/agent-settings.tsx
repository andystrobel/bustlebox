import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconFolderOpen as FolderOpenIcon, IconPlayerPlay as PlayIcon, IconSquare as SquareIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { callProvider, type Agent, type EffortLevel, type VoiceChoice, type VoiceProvider } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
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
import { SimpleSelect } from "@/components/simple-select";
import { AvatarPicker } from "@/components/agent-avatar";
import { api, connectionMode, isTauri, openExternal } from "@/lib/api";
import { useStore } from "@/lib/store";
import { RUNTIME_LABEL } from "@/lib/format";
import { playVoicePreview, type PreviewPlayback } from "@/lib/voice-preview";

const EFFORTS: EffortLevel[] = ["low", "medium", "high", "xhigh", "max"];
const LANGUAGES = [
  { value: "de", label: "Deutsch" },
  { value: "en", label: "English" },
];

export function AgentSettings({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const hosts = useStore((s) => s.server?.hosts ?? []);
  const accessProfiles = useStore((s) => s.accessProfiles);
  const [draft, setDraft] = useState(agent);
  const [saving, setSaving] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);

  useEffect(() => setDraft(agent), [agent]);
  // "Show workspace in Finder" only where the agent's computer is this one.
  const localHostId = useStore((s) => s.server?.localHostId);
  const [thisHostId, setThisHostId] = useState<string | null>(null);
  useEffect(() => {
    if (!isTauri()) return;
    void connectionMode()
      .then((mode) => setThisHostId(mode.mode === "hub" ? (localHostId ?? null) : mode.hostId))
      .catch(() => undefined);
  }, [localHostId]);
  const openWorkspace = async () => {
    try {
      const { path } = await api.agentWorkspace(agent.id);
      await openExternal(path);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    }
  };
  // CLIs and models of the computer the agent runs on.
  const host = hosts.find((h) => h.id === draft.hostId);
  const runtimes = host?.runtimes ?? [];

  const runtime = runtimes.find((r) => r.kind === draft.runtime);
  const model = runtime?.models.find((m) => m.id === draft.model);
  const efforts = draft.model ? (model?.efforts ?? []) : EFFORTS;
  const dirty = JSON.stringify(draft) !== JSON.stringify(agent);
  const patch = (p: Partial<Agent>) => setDraft((d) => ({ ...d, ...p }));

  const save = async () => {
    setSaving(true);
    try {
      await api.updateAgent(agent.id, {
        name: draft.name.trim() || agent.name,
        avatar: draft.avatar,
        systemPrompt: draft.systemPrompt,
        runtime: draft.runtime,
        model: draft.model,
        effort: draft.effort && efforts.includes(draft.effort) ? draft.effort : null,
        responseStyle: draft.responseStyle,
        responseLanguage: draft.responseLanguage,
        followupMode: draft.followupMode,
        permissionMode: draft.permissionMode,
        allowedTools: draft.allowedTools,
        hostId: draft.hostId,
        // A key of another computer or a runtime without Bedrock falls back to the subscription.
        accessProfileId: accessProfiles.some((p) => p.id === draft.accessProfileId && p.hostId === draft.hostId && p.runtime === draft.runtime)
          ? draft.accessProfileId
          : null,
        voices: draft.voices,
        voiceProvider: draft.voiceProvider ?? null,
      });
      toast.success(t("agent.saved"));
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-4xl grid-cols-[minmax(0,1fr)] gap-8 px-4 py-6 sm:px-6 lg:grid-cols-[repeat(2,minmax(0,1fr))]">
        <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
          <h3 className="text-sm font-medium">{t("agent.identity")}</h3>
          <AvatarPicker name={draft.name} value={draft.avatar} onChange={(avatar) => patch({ avatar })} />
          <Field id="name" label={t("agent.name")}>
            <Input
              id="name"
              value={draft.name}
              maxLength={60}
              onChange={(e) => patch({ name: e.target.value.replace(/[@\n]/g, "") })}
            />
          </Field>
          <Field id="prompt" label={t("agent.systemPrompt")} hint={t("agent.systemPromptHint")}>
            <Textarea
              id="prompt"
              rows={10}
              // Fixed height whatever the length: long prompts scroll inside, the form below stays put.
              className="h-80 resize-y overflow-y-auto font-mono text-xs field-sizing-fixed"
              value={draft.systemPrompt}
              onChange={(e) => patch({ systemPrompt: e.target.value })}
            />
          </Field>
          <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3">
            <Field id="style" label={t("agent.responseStyle")}>
              <SimpleSelect
                id="style"
                value={draft.responseStyle}
                onChange={(v) => v && patch({ responseStyle: v as Agent["responseStyle"] })}
                options={(["brief", "normal", "detailed"] as const).map((s) => ({ value: s, label: t(`agent.style_${s}`) }))}
              />
            </Field>
            <Field id="lang" label={t("agent.responseLanguage")}>
              <SimpleSelect
                id="lang"
                value={draft.responseLanguage}
                onChange={(v) => patch({ responseLanguage: v })}
                options={[{ value: null, label: t("agent.languageUi") }, ...LANGUAGES]}
              />
            </Field>
          </div>
          <VoiceFields agent={draft} onChange={(voices) => patch({ voices })} onProvider={(voiceProvider) => patch({ voiceProvider })} />
        </section>

        <section className="grid min-w-0 grid-cols-[minmax(0,1fr)] content-start gap-4">
          <h3 className="text-sm font-medium">{t("agent.execution")}</h3>
          <Field id="machine" label={t("hosts.host")} hint={t("hosts.hostHint")}>
            <SimpleSelect
              id="machine"
              value={draft.hostId}
              onChange={(v) => v && patch({ hostId: v })}
              options={hosts.map((h) => ({ value: h.id, label: h.online ? h.name : `${h.name} (${t("hosts.offline")})` }))}
            />
          </Field>
          <Field id="runtime" label={t("agent.runtime")} hint={t("agent.runtimeHint")}>
            <SimpleSelect
              id="runtime"
              value={draft.runtime}
              onChange={(v) => v && patch({ runtime: v as Agent["runtime"], model: null, effort: null })}
              options={(["claude", "codex", "gemini"] as const).map((kind) => {
                const info = runtimes.find((r) => r.kind === kind);
                return {
                  value: kind,
                  label: info?.available ? RUNTIME_LABEL[kind] : `${RUNTIME_LABEL[kind]} (${t("agent.runtimeMissing")})`,
                  disabled: !info?.available,
                };
              })}
            />
          </Field>
          <Field
            id="access"
            label={t("agent.access")}
            hint={t("accessProfiles.agentHint")}
          >
            <SimpleSelect
              id="access"
              value={accessProfiles.some((p) => p.id === draft.accessProfileId && p.hostId === draft.hostId && p.runtime === draft.runtime) ? draft.accessProfileId : null}
              onChange={(v) => patch({ accessProfileId: v })}
              options={[
                { value: null, label: t(draft.runtime === "gemini" ? "agent.accessCli" : "agent.accessSubscription") },
                // Only accesses on the agent's computer and for its AI tool.
                ...accessProfiles
                  .filter((p) => p.hostId === draft.hostId && p.runtime === draft.runtime)
                  .map((p) => ({ value: p.id, label: p.name })),
              ]}
            />
          </Field>
          <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3">
            <Field id="model" label={t("agent.model")}>
              <SimpleSelect
                id="model"
                value={draft.model}
                onChange={(v) => patch({ model: v })}
                options={[{ value: null, label: t("agent.modelDefault") }, ...(runtime?.models ?? []).map((m) => ({ value: m.id, label: m.label }))]}
              />
            </Field>
            <Field id="effort" label={t("agent.effort")}>
              <SimpleSelect
                id="effort"
                value={draft.effort && efforts.includes(draft.effort) ? draft.effort : null}
                onChange={(v) => patch({ effort: v as EffortLevel | null })}
                options={[{ value: null, label: t("agent.effortDefault") }, ...efforts.map((e) => ({ value: e, label: t(`agent.effort_${e}`) }))]}
              />
            </Field>
          </div>
          <Field id="permissions" label={t("agent.permissions")} hint={t(`agent.permissionHint_${draft.permissionMode}`)}>
            <SimpleSelect
              id="permissions"
              value={draft.permissionMode}
              onChange={(v) => v && patch({ permissionMode: v as Agent["permissionMode"] })}
              options={(["ask", "auto", "bypass"] as const).map((m) => ({ value: m, label: t(`agent.permission_${m}`) }))}
            />
          </Field>
          {draft.permissionMode !== "bypass" && (
            <Field id="allowed" label={t("agent.allowedTools")}>
              {draft.allowedTools.length === 0 ? (
                <p className="text-xs text-muted-foreground">{t("agent.allowedToolsEmpty")}</p>
              ) : (
                <ul className="grid gap-1">
                  {draft.allowedTools.map((tool) => (
                    <li key={tool} className="flex items-center gap-2 rounded-md border px-2 py-1">
                      <code className="truncate text-xs">{tool}</code>
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        className="ml-auto"
                        title={t("agent.removeTool")}
                        onClick={() => patch({ allowedTools: draft.allowedTools.filter((x) => x !== tool) })}
                      >
                        <XIcon />
                      </Button>
                    </li>
                  ))}
                </ul>
              )}
            </Field>
          )}
          <Field id="followup" label={t("agent.followup")}>
            <SimpleSelect
              id="followup"
              value={draft.followupMode}
              onChange={(v) => v && patch({ followupMode: v as Agent["followupMode"] })}
              options={(["steer", "after"] as const).map((m) => ({ value: m, label: t(`agent.followup_${m}`) }))}
            />
          </Field>
        </section>

        <div className="flex flex-wrap items-center gap-2 border-t pt-4 lg:col-span-2">
          <Button variant="ghost" className="text-destructive" onClick={() => setConfirmDelete(true)}>
            {t("agent.delete")}
          </Button>
          {/* Only the Finder of the agent's own computer can show its workspace; elsewhere say where it is. */}
          {thisHostId && thisHostId === agent.hostId ? (
            <Button variant="ghost" size="sm" className="text-muted-foreground" onClick={() => void openWorkspace()}>
              <FolderOpenIcon />
              {t("agent.workspaceOpen")}
            </Button>
          ) : (
            <Button variant="ghost" size="sm" disabled className="min-w-0">
              <FolderOpenIcon />
              <span className="truncate">{t("agent.workspaceElsewhere", { host: hosts.find((h) => h.id === agent.hostId)?.name ?? "?" })}</span>
            </Button>
          )}
          <div className="ml-auto flex gap-2">
            <Button variant="outline" disabled={!dirty || saving} onClick={() => setDraft(agent)}>
              {t("agent.cancel")}
            </Button>
            <Button disabled={!dirty || saving} onClick={() => void save()}>
              {t("agent.save")}
            </Button>
          </div>
        </div>
      </div>
      <AlertDialog open={confirmDelete} onOpenChange={setConfirmDelete}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("agent.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("agent.deleteBody", { name: agent.name })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("agent.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                void api.deleteAgent(agent.id).catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })))
              }
            >
              {t("agent.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}

/** Voice and speaking speed for the voice provider in use, with a sample (docs/voice.md, "Voices"). */
function VoiceFields({ agent, onChange, onProvider }: { agent: Agent; onChange: (voices: Agent["voices"]) => void; onProvider: (provider: VoiceProvider | null) => void }) {
  const { t, i18n } = useTranslation();
  const settings = useStore((s) => s.server?.voice);
  const [playing, setPlaying] = useState(false);
  const playback = useRef<PreviewPlayback | null>(null);
  useEffect(() => () => playback.current?.stop(), []);
  // Hidden while voice mode is off, or with a hub too old to know voices.
  if (!settings?.enabled || !settings.catalog) return null;
  // The provider calls use (own choice with a key, else the default); its voice is what is edited.
  const provider = callProvider({ voiceProvider: agent.voiceProvider ?? null }, settings);
  const catalog = settings.catalog[provider];
  const own = agent.voiceProvider ?? null;
  const ownMissingKey = !!own && own !== settings.provider && !settings.keys[settings.catalog[own].key];
  // Default first, then every provider with a key; an own choice without a key stays visible.
  const providerOptions = [
    { value: null, label: t("agent.voiceProviderDefault", { provider: t(`voice.provider_${settings.provider}`) }) },
    ...(Object.keys(settings.catalog) as VoiceProvider[])
      .filter((p) => settings.keys[settings.catalog[p].key] || p === own)
      .map((p) => ({ value: p, label: settings.keys[settings.catalog[p].key] ? t(`voice.provider_${p}`) : t("agent.voiceProviderNoKey", { provider: t(`voice.provider_${p}`) }) })),
  ];
  const choice: VoiceChoice = agent.voices?.[provider] ?? { voice: catalog.voices[0]!, speed: 1 };
  const set = (next: Partial<VoiceChoice>) => {
    playback.current?.stop();
    onChange({ ...agent.voices, [provider]: { ...choice, ...next } });
  };
  const listen = () => {
    if (playing) return playback.current?.stop();
    const run = playVoicePreview(agent.id, { provider, voice: choice });
    playback.current = run;
    setPlaying(true);
    run.done
      .catch((error: Error) => toast.error(t(`call.error_${error.message}`, { defaultValue: t("call.error_provider_error") })))
      .finally(() => {
        if (playback.current === run) playback.current = null;
        setPlaying(false);
      });
  };
  const speed = new Intl.NumberFormat(i18n.language, { minimumFractionDigits: 2, maximumFractionDigits: 2 }).format(choice.speed);
  return (
    <div className="grid gap-3 rounded-lg border p-3">
      <div className="flex items-center justify-between gap-2">
        <h4 className="text-sm font-medium">{t("agent.voiceTitle")}</h4>
        <Button
          variant="outline"
          size="sm"
          disabled={!settings.keys[catalog.key]}
          title={settings.keys[catalog.key] ? undefined : t("call.error_voice_not_configured")}
          onClick={listen}
        >
          {playing ? <SquareIcon /> : <PlayIcon />}
          {playing ? t("agent.voiceStop") : t("agent.voiceListen")}
        </Button>
      </div>
      <Field id="voice-provider" label={t("agent.voiceProvider")} hint={ownMissingKey ? undefined : t("agent.voiceProviderHint")}>
        <SimpleSelect
          id="voice-provider"
          value={own}
          onChange={(v) => {
            playback.current?.stop();
            onProvider(v as VoiceProvider | null);
          }}
          options={providerOptions}
        />
      </Field>
      {ownMissingKey && (
        <p className="text-xs leading-relaxed text-amber-700 dark:text-amber-400">
          {t("agent.voiceProviderFallback", { provider: t(`voice.provider_${own}`), fallback: t(`voice.provider_${settings.provider}`) })}
        </p>
      )}
      <div className="grid grid-cols-[repeat(2,minmax(0,1fr))] gap-3">
        <Field id="voice" label={t("agent.voice")}>
          <SimpleSelect
            id="voice"
            value={choice.voice}
            onChange={(v) => v && set({ voice: v })}
            // GPT-Live voices each belong to a language: shown with it (Flitz is currently broken at OpenAI).
            options={catalog.voices.map((v) => ({
              value: v,
              label: `${v.charAt(0).toUpperCase() + v.slice(1)}${catalog.groups?.[v] ? ` · ${languageName(catalog.groups[v], t, i18n.language)}` : ""}${provider === "openai-live" && v === "flitz" ? ` (${t("agent.voiceBroken")})` : ""}`,
            }))}
          />
        </Field>
        <Field id="voice-speed" label={t("agent.voiceSpeed")}>
          <div className="flex h-9 items-center gap-2">
            <input
              id="voice-speed"
              type="range"
              className="min-w-0 flex-1 accent-primary"
              min={catalog.speed.min}
              max={catalog.speed.max}
              step={0.05}
              value={choice.speed}
              onChange={(e) => set({ speed: Number(e.target.value) })}
            />
            <span className="w-12 text-right text-xs tabular-nums text-muted-foreground">{t("agent.voiceSpeedValue", { value: speed })}</span>
          </div>
        </Field>
      </div>
      <p className="text-xs text-muted-foreground">{t("agent.voiceHint", { provider: t(`voice.provider_${provider}`), name: agent.name })}</p>
    </div>
  );
}

function Field({ id, label, hint, children }: { id: string; label: string; hint?: string; children: React.ReactNode }) {
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A voice's language tag (e.g. "en-GB") as a name in the app language ("Englisch (Vereinigtes Königreich)"). */
function languageName(tag: string, t: (key: string) => string, language: string): string {
  if (tag === "en-US-southern") return t("agent.voiceLangUsSouthern");
  try {
    return new Intl.DisplayNames([language], { type: "language" }).of(tag) ?? tag;
  } catch {
    return tag;
  }
}
