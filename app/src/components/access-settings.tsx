import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCircleCheck as CheckCircle2Icon, IconKey as KeyRoundIcon, IconLoader as LoaderIcon, IconLock as LockIcon, IconLockOpen as LockOpenIcon, IconPencil as PencilIcon, IconPlayerPlay as PlayIcon, IconPlus as PlusIcon, IconTrash as Trash2Icon, IconWifiOff as WifiOffIcon, IconCircleX as XCircleIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { AccessProfileInfo, AccessTemplate, AccessVariable, RuntimeKind } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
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
import { SettingsField } from "@/components/settings-field";
import { SimpleSelect } from "@/components/simple-select";
import { api } from "@/lib/api";
import { loadAccessProfiles, thisHostId, useStore } from "@/lib/store";
import { RUNTIME_LABEL } from "@/lib/format";
import { cn } from "@/lib/utils";

/** Pre-filled variables per template (concept 3.3). Values the user must fill in stay empty. */
const TEMPLATES: Record<AccessTemplate, { runtime: RuntimeKind | null; variables: AccessVariable[] }> = {
  bedrock: {
    runtime: "claude",
    variables: [
      { name: "CLAUDE_CODE_USE_BEDROCK", value: "1", secret: false },
      { name: "AWS_REGION", value: "eu-central-1", secret: false },
      { name: "AWS_BEARER_TOKEN_BEDROCK", value: "", secret: true },
    ],
  },
  anthropic: { runtime: "claude", variables: [{ name: "ANTHROPIC_API_KEY", value: "", secret: true }] },
  openrouter: {
    runtime: "claude",
    variables: [
      { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", secret: false },
      { name: "ANTHROPIC_AUTH_TOKEN", value: "", secret: true },
      { name: "ANTHROPIC_API_KEY", value: "", secret: false },
    ],
  },
  custom: { runtime: null, variables: [{ name: "", value: "", secret: false }] },
};

/** Same rule as the hub: these decide which programs run, not who pays. */
const BLOCKED = /^(PATH|HOME|USER|LOGNAME|SHELL|TMPDIR|PWD|NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|DYLD_\w*|LD_\w*|BUSTLEBOX_\w*|CLAUDE_CONFIG_DIR|CODEX_HOME|GEMINI_\w*_DIR)$/;

/** Settings → AI providers → Access (concept 3.3). */
export function AccessSettings({ open }: { open: boolean }) {
  const { t } = useTranslation();
  const profiles = useStore((s) => s.accessProfiles);
  const agents = useStore((s) => s.agents);
  const hosts = useStore((s) => s.server?.hosts ?? []);
  const [editing, setEditing] = useState<AccessProfileInfo | "new" | null>(null);
  const [deleting, setDeleting] = useState<AccessProfileInfo | null>(null);
  const [testing, setTesting] = useState<string | null>(null);

  useEffect(() => {
    if (open) void loadAccessProfiles().catch(() => undefined);
  }, [open]);

  const hostName = (id: string) => hosts.find((h) => h.id === id)?.name ?? "?";
  const test = async (p: AccessProfileInfo) => {
    setTesting(p.id);
    try {
      const result = await api.testAccess(p.id);
      if (result.ok) toast.success(t("accessProfiles.testOk", { name: p.name, answer: result.message }));
      else toast.error(t("accessProfiles.testFailed", { name: p.name, error: result.message }));
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setTesting(null);
    }
  };

  return (
    <SettingsField
      label={t("accessProfiles.title")}
      hint={t("accessProfiles.hint")}
      action={
        <Button variant="ghost" size="sm" onClick={() => setEditing("new")}>
          <PlusIcon />
          {t("accessProfiles.add")}
        </Button>
      }
    >
      {profiles.length === 0 ? (
        <p className="rounded-lg border border-dashed px-3 py-2 text-xs text-muted-foreground">{t("accessProfiles.empty")}</p>
      ) : (
        <ul className="grid gap-1.5">
          {profiles.map((p) => {
            const users = agents.filter((a) => a.accessProfileId === p.id).map((a) => a.name);
            return (
              <li key={p.id} className="flex items-center gap-3 rounded-lg border px-3 py-2 text-sm">
                <KeyRoundIcon className="size-4 shrink-0 text-muted-foreground" />
                <div className="grid min-w-0 flex-1 gap-0.5">
                  <span className="truncate font-medium">{p.name}</span>
                  <span className="flex flex-wrap items-center gap-x-2 text-xs text-muted-foreground">
                    <span>
                      {RUNTIME_LABEL[p.runtime]} · {t(`accessProfiles.template_${p.template}`)} · {hostName(p.hostId)}
                    </span>
                    <SecretState profile={p} />
                    {users.length > 0 && <span>{t("accessProfiles.usedBy", { names: users.join(", ") })}</span>}
                  </span>
                </div>
                <Button variant="ghost" size="icon-xs" title={t("accessProfiles.test")} disabled={testing === p.id} onClick={() => void test(p)}>
                  {testing === p.id ? <LoaderIcon className="animate-spin" /> : <PlayIcon />}
                </Button>
                <Button variant="ghost" size="icon-xs" title={t("accessProfiles.editTitle")} onClick={() => setEditing(p)}>
                  <PencilIcon />
                </Button>
                <Button variant="ghost" size="icon-xs" title={t("accessProfiles.delete")} onClick={() => setDeleting(p)}>
                  <Trash2Icon />
                </Button>
              </li>
            );
          })}
        </ul>
      )}
      <AccessEditor profile={editing} onClose={() => setEditing(null)} />
      <AlertDialog open={!!deleting} onOpenChange={(o) => !o && setDeleting(null)}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>{t("accessProfiles.deleteTitle")}</AlertDialogTitle>
            <AlertDialogDescription>{t("accessProfiles.deleteBody", { name: deleting?.name ?? "" })}</AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>{t("accessProfiles.cancel")}</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() =>
                deleting &&
                void api
                  .deleteAccessProfile(deleting.id)
                  .then(() => loadAccessProfiles())
                  .catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })))
              }
            >
              {t("accessProfiles.delete")}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </SettingsField>
  );
}

function SecretState({ profile }: { profile: AccessProfileInfo }) {
  const { t } = useTranslation();
  if (!profile.variables.some((v) => v.secret)) return null;
  if (profile.missingSecrets === null)
    return (
      <span className="inline-flex items-center gap-1">
        <WifiOffIcon className="size-3" />
        {t("accessProfiles.keyUnknown")}
      </span>
    );
  if (profile.missingSecrets.length === 0)
    return (
      <span className="inline-flex items-center gap-1 text-emerald-700 dark:text-emerald-400">
        <CheckCircle2Icon className="size-3" />
        {t("accessProfiles.keyOk")}
      </span>
    );
  return (
    <span className="inline-flex items-center gap-1 text-destructive">
      <XCircleIcon className="size-3" />
      {t("accessProfiles.keyMissing", { names: profile.missingSecrets.join(", ") })}
    </span>
  );
}

type Row = AccessVariable & { stored: boolean };

function AccessEditor({ profile, onClose }: { profile: AccessProfileInfo | "new" | null; onClose: () => void }) {
  const { t } = useTranslation();
  const hosts = useStore((s) => s.server?.hosts ?? []);
  const here = useStore((s) => thisHostId(s));
  const existing = profile && profile !== "new" ? profile : null;
  const [name, setName] = useState("");
  const [template, setTemplate] = useState<AccessTemplate>("bedrock");
  const [runtime, setRuntime] = useState<RuntimeKind>("claude");
  const [hostId, setHostId] = useState<string | null>(null);
  const [rows, setRows] = useState<Row[]>([]);
  const [busy, setBusy] = useState(false);

  const applyTemplate = (next: AccessTemplate) => {
    setTemplate(next);
    const tpl = TEMPLATES[next];
    if (tpl.runtime) setRuntime(tpl.runtime);
    setRows(tpl.variables.map((v) => ({ ...v, stored: false })));
  };

  useEffect(() => {
    if (!profile) return;
    setName(existing?.name ?? "");
    setHostId(existing?.hostId ?? here ?? hosts.find((h) => h.local)?.id ?? null);
    if (existing) {
      setTemplate(existing.template);
      setRuntime(existing.runtime);
      setRows(existing.variables.map((v) => ({ ...v, stored: v.secret })));
    } else {
      applyTemplate("bedrock");
    }
  }, [profile]);

  const host = hosts.find((h) => h.id === hostId);
  const patchRow = (index: number, patch: Partial<Row>) => setRows((list) => list.map((r, i) => (i === index ? { ...r, ...patch } : r)));
  const names = rows.map((r) => r.name.trim());
  const rowError = (r: Row, i: number): string | null => {
    const n = r.name.trim();
    if (!/^[A-Z][A-Z0-9_]{0,63}$/.test(n)) return t("accessProfiles.nameInvalid");
    if (BLOCKED.test(n)) return t("accessProfiles.nameBlocked");
    if (names.indexOf(n) !== i) return t("accessProfiles.nameTwice");
    if (r.secret && !r.value && !r.stored) return t("accessProfiles.secretEmpty");
    return null;
  };
  const errors = rows.map(rowError);
  const valid = name.trim().length > 0 && !!hostId && rows.length > 0 && errors.every((e) => !e) && !!host?.online;

  const save = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!valid) return;
    setBusy(true);
    const variables = rows.map(({ name: n, value, secret }) => ({ name: n.trim(), value: secret ? value.trim() : value, secret }));
    try {
      if (existing) await api.updateAccessProfile(existing.id, { name: name.trim(), variables });
      else await api.createAccessProfile({ name: name.trim(), template, runtime, hostId: hostId!, variables });
      await loadAccessProfiles();
      toast.success(t("accessProfiles.saved", { host: host?.name ?? "" }));
      onClose();
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={!!profile} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-h-[90vh] overflow-y-auto sm:max-w-2xl">
        <form onSubmit={save} className="grid gap-5" autoComplete="off">
          <DialogHeader>
            <DialogTitle>{existing ? t("accessProfiles.editTitle") : t("accessProfiles.newTitle")}</DialogTitle>
            <DialogDescription>{t("accessProfiles.editorIntro")}</DialogDescription>
          </DialogHeader>
          <div className="grid gap-4 sm:grid-cols-2">
            <SettingsField id="access-name" label={t("accessProfiles.name")} hint={t("accessProfiles.nameHint")}>
              <Input id="access-name" autoFocus maxLength={60} placeholder={t("accessProfiles.namePlaceholder")} value={name} onChange={(e) => setName(e.target.value)} />
            </SettingsField>
            {!existing && (
              <SettingsField id="access-template" label={t("accessProfiles.template")} hint={t("accessProfiles.templateHint")}>
                <SimpleSelect
                  id="access-template"
                  value={template}
                  onChange={(v) => v && applyTemplate(v as AccessTemplate)}
                  options={(["bedrock", "anthropic", "openrouter", "custom"] as const).map((k) => ({ value: k, label: t(`accessProfiles.template_${k}`) }))}
                />
              </SettingsField>
            )}
            <SettingsField id="access-runtime" label={t("accessProfiles.runtime")} hint={t("accessProfiles.runtimeHint")}>
              {existing || TEMPLATES[template].runtime ? (
                <Input id="access-runtime" readOnly value={RUNTIME_LABEL[runtime]} />
              ) : (
                <SimpleSelect
                  id="access-runtime"
                  value={runtime}
                  onChange={(v) => v && setRuntime(v as RuntimeKind)}
                  options={(["claude", "codex", "gemini"] as const).map((k) => ({ value: k, label: RUNTIME_LABEL[k] }))}
                />
              )}
            </SettingsField>
            <SettingsField id="access-host" label={t("accessProfiles.host")} hint={host && !host.online ? t("accessProfiles.offline") : t("accessProfiles.hostHint")}>
              {existing ? (
                <Input id="access-host" readOnly value={host?.name ?? "?"} />
              ) : (
                <SimpleSelect
                  id="access-host"
                  value={hostId}
                  onChange={(v) => v && setHostId(v)}
                  options={hosts.map((h) => ({ value: h.id, label: h.online ? h.name : `${h.name} (${t("hosts.offline")})` }))}
                />
              )}
            </SettingsField>
          </div>

          <SettingsField label={t("accessProfiles.variables")} hint={t("accessProfiles.variablesHint")}>
            <div className="grid gap-2">
              {rows.map((row, index) => (
                <div key={index} className="grid gap-1">
                  <div className="flex items-center gap-2">
                    <Input
                      aria-label={t("accessProfiles.varName")}
                      className="w-[45%] font-mono text-xs"
                      placeholder="VARIABLE_NAME"
                      spellCheck={false}
                      value={row.name}
                      aria-invalid={!!errors[index] && row.name.length > 0 && errors[index] !== t("accessProfiles.secretEmpty")}
                      onChange={(e) => patchRow(index, { name: e.target.value.toUpperCase().replace(/[^A-Z0-9_]/g, "_") })}
                    />
                    <Input
                      aria-label={t("accessProfiles.varValue")}
                      className="flex-1 font-mono text-xs"
                      type={row.secret ? "password" : "text"}
                      autoComplete={row.secret ? "new-password" : "off"}
                      spellCheck={false}
                      placeholder={row.secret ? (row.stored ? t("accessProfiles.secretKept") : t("accessProfiles.secretPlaceholder")) : ""}
                      value={row.value}
                      aria-invalid={errors[index] === t("accessProfiles.secretEmpty")}
                      onChange={(e) => patchRow(index, { value: e.target.value })}
                    />
                    <Button
                      type="button"
                      variant={row.secret ? "secondary" : "ghost"}
                      size="icon-sm"
                      aria-pressed={row.secret}
                      title={row.secret ? t("accessProfiles.secretOn") : t("accessProfiles.secretOff")}
                      // Turning a stored secret into a plain value needs the value typed again.
                      onClick={() => patchRow(index, { secret: !row.secret, value: "", stored: false })}
                    >
                      {row.secret ? <LockIcon /> : <LockOpenIcon />}
                    </Button>
                    <Button type="button" variant="ghost" size="icon-sm" title={t("accessProfiles.removeVar")} onClick={() => setRows((list) => list.filter((_, i) => i !== index))}>
                      <XIcon />
                    </Button>
                  </div>
                  {errors[index] && row.name.length > 0 && <p className={cn("text-xs text-destructive")}>{errors[index]}</p>}
                </div>
              ))}
              <Button type="button" variant="outline" size="sm" className="w-fit" onClick={() => setRows((list) => [...list, { name: "", value: "", secret: false, stored: false }])}>
                <PlusIcon />
                {t("accessProfiles.addVar")}
              </Button>
            </div>
          </SettingsField>

          <DialogFooter>
            <Button type="button" variant="outline" onClick={onClose}>
              {t("accessProfiles.cancel")}
            </Button>
            <Button type="submit" disabled={!valid || busy}>
              {busy && <LoaderIcon className="animate-spin" />}
              {t("accessProfiles.save")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
