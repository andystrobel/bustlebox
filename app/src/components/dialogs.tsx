import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconPlus as PlusIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { RuntimeKind } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { SimpleSelect } from "@/components/simple-select";
import { AvatarPicker } from "@/components/agent-avatar";
import { api } from "@/lib/api";
import { select, thisHostId, useStore } from "@/lib/store";
import { RUNTIME_LABEL } from "@/lib/format";

export function NewAgentDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const { t } = useTranslation();
  const hosts = useStore((s) => s.server?.hosts ?? []);
  // New agents run on the computer this window is on, unless chosen otherwise.
  const here = useStore((s) => thisHostId(s));
  const [hostId, setHostId] = useState<string | null>(null);
  const chosenHost = hosts.find((h) => h.id === (hostId ?? here)) ?? hosts.find((h) => h.local);
  const runtimes = chosenHost?.runtimes ?? [];
  const firstAvailable = runtimes.find((r) => r.available)?.kind ?? "claude";
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<string | null>(null);
  const [runtime, setRuntime] = useState<RuntimeKind | null>(null);
  const [busy, setBusy] = useState(false);
  const chosen = runtime ?? firstAvailable;

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!name.trim()) return;
    setBusy(true);
    try {
      const agent = await api.createAgent({ name: name.trim(), runtime: chosen, avatar, hostId: chosenHost?.id });
      onOpenChange(false);
      setName("");
      setAvatar(null);
      setRuntime(null);
      setHostId(null);
      // The general project arrives via the event stream; select once it is there.
      setTimeout(() => select({ agentId: agent.id }), 50);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("agent.createTitle")}</DialogTitle>
            <DialogDescription>{t("agent.createHint")}</DialogDescription>
          </DialogHeader>
          <AvatarPicker name={name} value={avatar} onChange={setAvatar} />
          <div className="grid gap-2">
            <Label htmlFor="agent-name">{t("agent.name")}</Label>
            <Input
              id="agent-name"
              autoFocus
              value={name}
              maxLength={60}
              placeholder={t("agent.namePlaceholder")}
              onChange={(e) => setName(e.target.value.replace(/[@\n]/g, ""))}
            />
          </div>
          {hosts.length > 1 && (
            <div className="grid gap-2">
              <Label htmlFor="agent-host">{t("hosts.host")}</Label>
              <SimpleSelect
                id="agent-host"
                value={chosenHost?.id ?? null}
                onChange={(v) => {
                  setHostId(v);
                  setRuntime(null);
                }}
                options={hosts.map((h) => ({
                  value: h.id,
                  label: h.online ? h.name : `${h.name} (${t("hosts.offline")})`,
                  disabled: !h.online,
                }))}
              />
            </div>
          )}
          <div className="grid gap-2">
            <Label htmlFor="agent-runtime">{t("agent.runtime")}</Label>
            <SimpleSelect
              id="agent-runtime"
              value={chosen}
              onChange={(v) => v && setRuntime(v as RuntimeKind)}
              options={(["claude", "codex", "gemini"] as const).map((kind) => {
                const info = runtimes.find((r) => r.kind === kind);
                return {
                  value: kind,
                  label: info?.available ? `${RUNTIME_LABEL[kind]} ${info.version ?? ""}` : `${RUNTIME_LABEL[kind]} (${t("agent.runtimeMissing")})`,
                  disabled: !info?.available,
                };
              })}
            />
          </div>
          <DialogFooter>
            <Button type="submit" disabled={busy || !name.trim()}>
              {t("agent.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}

export function NewProjectDialog({
  agentId,
  onOpenChange,
}: {
  agentId: string | null;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const [title, setTitle] = useState("");
  // Instructions are optional: the field only shows up on request.
  const [showInstructions, setShowInstructions] = useState(false);
  const [instructions, setInstructions] = useState("");
  const [busy, setBusy] = useState(false);
  const reset = () => {
    setTitle("");
    setInstructions("");
    setShowInstructions(false);
  };
  const close = (open: boolean) => {
    onOpenChange(open);
    if (!open) reset();
  };
  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (!agentId || !title.trim()) return;
    setBusy(true);
    try {
      const project = await api.createProject({ agentId, title: title.trim(), instructions: instructions.trim() || null });
      select({ agentId, projectId: project.id, tab: "chat" });
      close(false);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={agentId !== null} onOpenChange={close}>
      <DialogContent className={showInstructions ? "sm:max-w-xl" : undefined}>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>{t("project.newTitle")}</DialogTitle>
          </DialogHeader>
          <div className="grid gap-2">
            <Label htmlFor="project-title">{t("project.titleLabel")}</Label>
            <Input
              id="project-title"
              autoFocus
              value={title}
              maxLength={200}
              placeholder={t("project.titlePlaceholder")}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>
          {showInstructions ? (
            <div className="grid gap-2">
              <Label htmlFor="project-instructions">{t("instructions.title")}</Label>
              <Textarea
                id="project-instructions"
                autoFocus
                value={instructions}
                maxLength={20_000}
                placeholder={t("instructions.placeholder")}
                className="field-sizing-fixed h-40 max-md:h-32"
                onChange={(e) => setInstructions(e.target.value)}
                // Enter makes new lines here; ⌘/Ctrl+Enter creates the project.
                onKeyDown={(e) => {
                  if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) e.currentTarget.form?.requestSubmit();
                }}
              />
              <p className="text-xs text-muted-foreground">{t("instructions.createHint")}</p>
            </div>
          ) : (
            <button
              type="button"
              className="flex w-fit items-center gap-1.5 text-sm text-muted-foreground underline-offset-4 hover:text-foreground hover:underline"
              onClick={() => setShowInstructions(true)}
            >
              <PlusIcon className="size-3.5" />
              {t("instructions.add")}
            </button>
          )}
          <DialogFooter>
            <Button type="submit" disabled={busy || !title.trim()}>
              {t("project.create")}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
