import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconAlertTriangle as AlertTriangleIcon, IconCircleCheck as CheckCircle2Icon, IconExternalLink as ExternalLinkIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { MAX_VOICE_TERM_LENGTH, MAX_VOICE_TERMS, type DictationEngine, type VoiceKeyCheck, type VoiceKeyProvider, type VoiceProvider, type VoiceSettings } from "@server/protocol.ts";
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
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { TagInput, type TagRejection } from "@/components/tag-input";
import { SettingsCard, SettingsField } from "@/components/settings-field";
import { api, ApiError, openExternal } from "@/lib/api";
import { useStore } from "@/lib/store";
import { systemDictationAvailable } from "@/lib/dictation";
import { cn } from "@/lib/utils";

const PROVIDERS: VoiceProvider[] = ["openai", "openai-live", "xai", "gemini"];
const KEYS: VoiceKeyProvider[] = ["openai", "xai", "gemini"];
const KEY_PAGE: Record<VoiceKeyProvider, string> = {
  openai: "https://platform.openai.com/api-keys",
  xai: "https://console.x.ai",
  gemini: "https://aistudio.google.com/apikey",
};

/** Settings → Language: voice calls, dictation, and the provider keys they share (stored on the hub only). */
export function VoiceSettingsPage() {
  const { t } = useTranslation();
  const voice = useStore((s) => s.server?.voice);
  const [busy, setBusy] = useState(false);
  if (!voice) return null;

  const update = async (patch: { enabled?: boolean; provider?: VoiceProvider; dictationEnabled?: boolean; dictationEngine?: DictationEngine }) => {
    setBusy(true);
    try {
      await api.setVoiceSettings(patch);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="grid gap-5">
      {/* Voice calls: on/off, which provider talks. */}
      <SettingsCard title={t("voice.title")} description={t("voice.explain")}>
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={voice.enabled} disabled={busy} onCheckedChange={(enabled) => void update({ enabled })} />
          {t("voice.enabled")}
        </label>
        {voice.enabled && (
          <div className="grid gap-1">
            <h4 className="text-sm font-medium">{t("voice.defaultProvider")}</h4>
            <p className="text-xs leading-relaxed text-muted-foreground">{t("voice.defaultProviderHint")}</p>
          </div>
        )}
        {voice.enabled && (
          <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t("voice.defaultProvider")}>
            {PROVIDERS.map((p) => (
              <button
                key={p}
                type="button"
                role="radio"
                aria-checked={voice.provider === p}
                disabled={busy}
                onClick={() => voice.provider !== p && void update({ provider: p })}
                className={cn(
                  "grid gap-1 rounded-lg border p-3 text-left transition-colors",
                  voice.provider === p ? "border-primary bg-primary/5 ring-1 ring-primary" : "hover:bg-muted/50",
                )}
              >
                <span className="flex items-center gap-2 text-sm font-medium">
                  {t(`voice.provider_${p}`)}
                  {p === "openai" && <span className="rounded bg-muted px-1.5 py-px text-[10px] font-normal text-muted-foreground">{t("voice.recommended")}</span>}
                </span>
                <span className="text-xs leading-relaxed text-muted-foreground">{t(`voice.provider_${p}_hint`)}</span>
              </button>
            ))}
          </div>
        )}
        {voice.enabled && !voice.configured && (
          <div className="flex gap-2.5 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed">
            <AlertTriangleIcon className="mt-px size-4 shrink-0 text-amber-600 dark:text-amber-400" />
            <p>{t("voice.missingKey", { provider: t(`voice.key_${voice.catalog?.[voice.provider]?.key ?? voice.provider}`) })}</p>
          </div>
        )}
        <ul className="grid gap-1.5 text-xs leading-relaxed text-muted-foreground">
          <li>{t("voice.privacy")}</li>
          <li>{t("voice.costs")}</li>
        </ul>
      </SettingsCard>

      {/* Dictation: independent of calls; the user picks the recognition (docs/voice.md, "Dictation"). */}
      <SettingsCard title={t("voice.dictationTitle")} description={t("voice.dictationExplain")}>
        <label className="flex items-center gap-3 text-sm">
          <Switch checked={voice.dictationEnabled} disabled={busy} onCheckedChange={(dictationEnabled) => void update({ dictationEnabled })} />
          {t("voice.dictationEnabled")}
        </label>
        {voice.dictationEnabled && <DictationEngines voice={voice} busy={busy} onChoose={(dictationEngine) => void update({ dictationEngine })} />}
      </SettingsCard>

      {/* Vocabulary: for calls with every provider and for dictation (docs/voice.md, "Vocabulary"). */}
      {(voice.enabled || voice.dictationEnabled) && <Vocabulary voice={voice} />}

      {/* Keys: shared by calls and dictation. */}
      <div className="grid gap-1">
        <h3 className="text-sm font-medium">{t("voice.keysTitle")}</h3>
        <p className="text-xs text-muted-foreground">{t("voice.keysExplain")}</p>
      </div>
      {KEYS.map((p) => (
        <div key={p} id={`voice-key-card-${p}`} className="scroll-mt-4">
          <KeyCard provider={p} voice={voice} />
        </div>
      ))}
    </div>
  );
}

/** Names and terms calls and dictation should hear and spell right, as tags. Saved on every change. */
function Vocabulary({ voice }: { voice: VoiceSettings }) {
  const { t } = useTranslation();
  // Shown at once; the hub's answer (server.info) brings the stored list.
  const [terms, setTerms] = useState<string[] | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const shown = terms ?? voice.terms ?? [];

  const save = async (next: string[]) => {
    setTerms(next);
    setNotice(null);
    try {
      await api.setVoiceSettings({ terms: next });
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
      setTerms(null);
    }
  };
  // The hub's list arrived and matches what is shown: follow the hub again (e.g. another device).
  const stored = JSON.stringify(voice.terms ?? []);
  useEffect(() => {
    if (terms && JSON.stringify(terms) === stored) setTerms(null);
  }, [stored, terms]);
  const reject = ({ reason, value }: TagRejection) =>
    setNotice(t(`voice.termsRejected_${reason}`, { term: value, max: reason === "full" ? MAX_VOICE_TERMS : MAX_VOICE_TERM_LENGTH }));

  return (
    <SettingsCard title={t("voice.termsTitle")} description={t("voice.termsExplain")}>
      <TagInput
        value={shown}
        onChange={(next) => void save(next)}
        onReject={reject}
        max={MAX_VOICE_TERMS}
        maxLength={MAX_VOICE_TERM_LENGTH}
        placeholder={t("voice.termsPlaceholder")}
        removeLabel={(term) => t("voice.termsRemove", { term })}
        aria-label={t("voice.termsTitle")}
      />
      {notice && <p className="text-xs text-amber-700 dark:text-amber-400">{notice}</p>}
      <p className="text-xs leading-relaxed text-muted-foreground">{t("voice.termsHint")}</p>
    </SettingsCard>
  );
}

/** The two dictation recognitions as cards; OpenAI without a key falls back to the system one. */
function DictationEngines({ voice, busy, onChoose }: { voice: VoiceSettings; busy: boolean; onChoose: (engine: DictationEngine) => void }) {
  const { t } = useTranslation();
  // Older hubs do not know the choice yet: they use OpenAI whenever its key is stored.
  const engine: DictationEngine = voice.dictationEngine ?? "openai";
  const hasKey = voice.keys.openai;
  const system = systemDictationAvailable();
  const toKey = () => document.getElementById("voice-key-card-openai")?.scrollIntoView({ behavior: "smooth", block: "start" });
  const options: Array<{ id: DictationEngine; hint: string }> = [
    { id: "openai", hint: t("voice.dictationOpenaiHint") },
    { id: "system", hint: system ? t("voice.dictationSystemHint") : t("voice.dictationSystemUnavailable") },
  ];
  return (
    <div className="grid gap-2">
      <div className="grid gap-2 sm:grid-cols-2" role="radiogroup" aria-label={t("voice.dictationEngine")}>
        {options.map(({ id, hint }) => (
          <button
            key={id}
            type="button"
            role="radio"
            aria-checked={engine === id}
            disabled={busy}
            onClick={() => engine !== id && onChoose(id)}
            className={cn(
              "grid content-start gap-1 rounded-lg border p-3 text-left transition-colors",
              engine === id ? "border-primary bg-primary/5 ring-1 ring-primary" : "hover:bg-muted/50",
            )}
          >
            <span className="flex items-center gap-2 text-sm font-medium">
              {t(`voice.dictation_${id}`)}
              {id === "openai" && <span className="rounded bg-muted px-1.5 py-px text-[10px] font-normal text-muted-foreground">{t("voice.recommended")}</span>}
            </span>
            <span className="text-xs leading-relaxed text-muted-foreground">{hint}</span>
          </button>
        ))}
      </div>
      {engine === "openai" && !hasKey && (
        <div className="flex flex-wrap items-center gap-x-3 gap-y-2 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs leading-relaxed">
          <AlertTriangleIcon className="size-4 shrink-0 text-amber-600 dark:text-amber-400" />
          <p className="min-w-0 flex-1">{system ? t("voice.dictationNeedsKey") : t("voice.dictationNeedsKeyNoSystem")}</p>
          <Button variant="outline" size="sm" onClick={toKey}>
            {t("voice.dictationAddKey")}
          </Button>
        </div>
      )}
    </div>
  );
}

/** What a key is used for right now: default calls, agents with their own provider, dictation. */
function useKeyUses(provider: VoiceKeyProvider, voice: VoiceSettings) {
  const { t } = useTranslation();
  const agents = useStore((s) => s.agents);
  const keyOf = (p: VoiceProvider) => voice.catalog?.[p]?.key ?? p;
  const defaultCalls = voice.enabled && keyOf(voice.provider) === provider;
  const ownAgents = voice.enabled
    ? agents.filter((a) => a.voiceProvider && a.voiceProvider !== voice.provider && keyOf(a.voiceProvider) === provider).map((a) => a.name)
    : [];
  const dictation = provider === "openai" && voice.dictationEnabled && (voice.dictationEngine ?? "openai") === "openai";
  const labels = [
    ...(defaultCalls ? [t("voice.useDefaultCalls")] : []),
    ...(ownAgents.length ? [t("voice.useAgentCalls", { names: ownAgents.join(", ") })] : []),
    ...(dictation ? [t("voice.useDictation")] : []),
  ];
  const consequences = [
    ...(defaultCalls ? [t("voice.removeDefaultCalls")] : []),
    ...(ownAgents.length ? [t("voice.removeAgentCalls", { names: ownAgents.join(", ") })] : []),
    ...(dictation ? [t("voice.removeDictation")] : []),
  ];
  return { labels, consequences };
}

function KeyCard({ provider, voice }: { provider: VoiceKeyProvider; voice: VoiceSettings }) {
  const { t } = useTranslation();
  const stored = voice.keys[provider];
  const [replacing, setReplacing] = useState(false);
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const name = t(`voice.key_${provider}`);
  const uses = useKeyUses(provider, voice);
  const [confirmRemove, setConfirmRemove] = useState(false);

  const reasonText = (check: VoiceKeyCheck) => t(`voice.check_${check.reason ?? "error"}`, { provider: name, status: check.status ?? "" });

  const save = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await api.saveVoiceKey(provider, key.trim());
      setKey("");
      setReplacing(false);
      toast.success(t("voice.keySaved", { provider: name }));
    } catch (error) {
      const check = error instanceof ApiError ? (error.data as { check?: VoiceKeyCheck } | undefined)?.check : undefined;
      setProblem(check ? reasonText(check) : t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const check = async () => {
    setBusy(true);
    setProblem(null);
    try {
      const result = await api.checkVoiceKey(provider);
      if (result.ok) toast.success(t("voice.checkOk", { provider: name }));
      else setProblem(reasonText(result));
    } catch (error) {
      setProblem(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const remove = async () => {
    setBusy(true);
    setProblem(null);
    try {
      await api.deleteVoiceKey(provider);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <SettingsCard title={t("voice.keyTitle", { provider: name })} description={`${t(`voice.keyUse_${provider}`)} ${t("voice.keyHint")}`}>
      {stored && !replacing ? (
        <div className="flex flex-wrap items-center gap-2">
          <span className="mr-auto flex items-center gap-1.5 text-sm text-emerald-600 dark:text-emerald-400">
            <CheckCircle2Icon className="size-4" />
            {t("voice.keyStored")}
          </span>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => void check()}>
            {t("voice.check")}
          </Button>
          <Button variant="outline" size="sm" disabled={busy} onClick={() => setReplacing(true)}>
            {t("voice.replace")}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            className="text-destructive hover:text-destructive"
            disabled={busy}
            onClick={() => (uses.consequences.length ? setConfirmRemove(true) : void remove())}
          >
            {t("voice.remove")}
          </Button>
        </div>
      ) : (
        <SettingsField
          id={`voice-key-${provider}`}
          label={t("voice.keyLabel")}
          action={
            <button
              type="button"
              className="flex items-center gap-1 text-xs text-muted-foreground hover:text-foreground"
              onClick={() => void openExternal(KEY_PAGE[provider])}
            >
              {t("voice.createKey")}
              <ExternalLinkIcon className="size-3" />
            </button>
          }
          hint={t("voice.keyFieldHint")}
        >
          <form
            className="flex gap-2"
            onSubmit={(e) => {
              e.preventDefault();
              if (key.trim()) void save();
            }}
          >
            <Input
              id={`voice-key-${provider}`}
              type="password"
              autoComplete="off"
              spellCheck={false}
              placeholder={provider === "openai" ? "sk-…" : "xai-…"}
              value={key}
              onChange={(e) => setKey(e.target.value)}
              disabled={busy}
            />
            <Button type="submit" disabled={busy || !key.trim()}>
              {busy ? t("voice.checking") : t("voice.save")}
            </Button>
            {stored && (
              <Button type="button" variant="ghost" disabled={busy} onClick={() => (setReplacing(false), setKey(""), setProblem(null))}>
                {t("voice.cancel")}
              </Button>
            )}
          </form>
        </SettingsField>
      )}
      {problem && (
        <p role="alert" className="text-xs leading-relaxed text-destructive">
          {problem}
        </p>
      )}
      {/* Live: what this key does right now, so one key serving several features is plain to see. */}
      <p className="text-xs leading-relaxed text-muted-foreground">
        {uses.labels.length ? t("voice.usedFor", { uses: uses.labels.join(" · ") }) : t("voice.unused")}
      </p>
      <AlertDialog open={confirmRemove} onOpenChange={setConfirmRemove}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("voice.removeTitle", { provider: name })}</AlertDialogTitle>
            <AlertDialogDescription render={<div />}>
              <ul className="grid list-disc gap-1 pl-4">
                {uses.consequences.map((c) => (
                  <li key={c}>{c}</li>
                ))}
              </ul>
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("voice.cancel")}</AlertDialogCancel>
            <AlertDialogAction variant="destructive" onClick={() => void remove()}>
              {t("voice.remove")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsCard>
  );
}
