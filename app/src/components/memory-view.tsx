import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconBrain as BrainIcon, IconCheck as CheckIcon, IconChevronRight as ChevronRightIcon, IconPencil as PencilIcon, IconPlus as PlusIcon, IconStar as StarIcon, IconTrash as Trash2Icon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { Agent, MemoryNote, RuntimeMemoryFile } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { SimpleSelect } from "@/components/simple-select";
import { MarkdownText } from "@/components/chat/message-parts";
import { api } from "@/lib/api";
import { loadMemory, openProject, useStore } from "@/lib/store";
import { formatTime, shortPath } from "@/lib/format";
import { parseProjectLink } from "@/lib/links";

type Draft = { id: string | null; kind: MemoryNote["kind"]; title: string; content: string };

export function MemoryView({ agent }: { agent: Agent }) {
  const { t } = useTranslation();
  const notes = useStore((s) => s.memory[agent.id]);
  const [draft, setDraft] = useState<Draft | null>(null);
  const [runtimeFiles, setRuntimeFiles] = useState<RuntimeMemoryFile[] | null>(null);

  useEffect(() => {
    void loadMemory(agent.id).catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));
    if (agent.runtime === "claude") void api.runtimeMemory(agent.id).then(setRuntimeFiles).catch(() => setRuntimeFiles([]));
  }, [agent.id, agent.runtime]);

  const run = (action: () => Promise<unknown>) =>
    action().catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));

  const active = (notes ?? []).filter((n) => n.status === "active");
  const core = active.filter((n) => n.kind === "core");
  const other = active.filter((n) => n.kind === "note");
  const proposals = (notes ?? []).filter((n) => n.status === "proposed");
  const byId = new Map((notes ?? []).map((n) => [n.id, n]));

  const save = async () => {
    if (!draft || !draft.title.trim() || !draft.content.trim()) return;
    await run(() =>
      draft.id
        ? api.updateMemory(draft.id, { kind: draft.kind, title: draft.title.trim(), content: draft.content.trim() })
        : api.createMemory(agent.id, { kind: draft.kind, title: draft.title.trim(), content: draft.content.trim() }),
    );
    setDraft(null);
  };

  const entry = (note: MemoryNote) =>
    draft?.id === note.id ? (
      <Editor key={note.id} draft={draft} setDraft={setDraft} onSave={save} />
    ) : (
      <li key={note.id} className="group/note rounded-lg border px-3 py-2.5">
        <div className="flex items-start gap-2">
          <div className="min-w-0 flex-1">
            <p className="text-sm font-medium [overflow-wrap:anywhere]">{note.title}</p>
            <div className="text-sm [overflow-wrap:anywhere] text-muted-foreground">
              <MarkdownText text={note.content} />
            </div>
            <p className="mt-1 flex flex-wrap gap-x-2 text-[11px] text-muted-foreground/80">
              <span>{formatTime(note.updatedAt, "de")}</span>
              {note.source && <SourceLink source={note.source} />}
            </p>
          </div>
          {/* Touch screens have no hover: the actions stay visible there. */}
          <div className="flex shrink-0 gap-0.5 opacity-0 transition-opacity group-hover/note:opacity-100 focus-within:opacity-100 [@media(hover:none)]:opacity-100">
            <Button
              variant="ghost"
              size="icon-xs"
              title={note.kind === "core" ? t("memory.makeNote") : t("memory.makeCore")}
              onClick={() => void run(() => api.updateMemory(note.id, { kind: note.kind === "core" ? "note" : "core" }))}
            >
              <StarIcon className={note.kind === "core" ? "fill-current text-amber-500" : ""} />
            </Button>
            <Button
              variant="ghost"
              size="icon-xs"
              title={t("memory.edit")}
              onClick={() => setDraft({ id: note.id, kind: note.kind, title: note.title, content: note.content })}
            >
              <PencilIcon />
            </Button>
            <Button variant="ghost" size="icon-xs" title={t("memory.delete")} onClick={() => void run(() => api.deleteMemory(note.id))}>
              <Trash2Icon />
            </Button>
          </div>
        </div>
      </li>
    );

  return (
    <div className="flex-1 overflow-y-auto">
      <div className="mx-auto grid max-w-3xl grid-cols-[minmax(0,1fr)] gap-6 px-6 py-6 max-md:px-4">
        <div className="flex items-start gap-3">
          <BrainIcon className="mt-0.5 size-5 text-muted-foreground" />
          <div className="min-w-0 flex-1">
            <h3 className="text-sm font-medium">{t("memory.title", { name: agent.name })}</h3>
            <p className="text-xs text-muted-foreground">{t("memory.intro", { name: agent.name })}</p>
          </div>
          <Button size="sm" variant="outline" className="shrink-0 max-md:size-8 max-md:px-0" aria-label={t("memory.add")} onClick={() => setDraft({ id: null, kind: "note", title: "", content: "" })}>
            <PlusIcon />
            <span className="max-md:hidden">{t("memory.add")}</span>
          </Button>
        </div>

        {draft && draft.id === null && <Editor draft={draft} setDraft={setDraft} onSave={save} />}

        {proposals.length > 0 && (
          <section className="grid grid-cols-[minmax(0,1fr)] gap-2">
            <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("memory.proposals")}</h4>
            <p className="text-xs text-muted-foreground">{t("memory.proposalsHint")}</p>
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">
              {proposals.map((p) => (
                <li key={p.id} className="rounded-lg border border-sky-500/40 bg-sky-500/5 px-3 py-2.5 [overflow-wrap:anywhere]">
                  <p className="text-sm font-medium">
                    {p.title}
                    {p.replaces && byId.get(p.replaces) && (
                      <span className="ml-2 text-xs font-normal text-muted-foreground">
                        {t("memory.replaces", { title: byId.get(p.replaces)!.title })}
                      </span>
                    )}
                  </p>
                  {p.replaces && byId.get(p.replaces) && (
                    <p className="text-xs text-muted-foreground line-through">{byId.get(p.replaces)!.content}</p>
                  )}
                  <p className="text-sm">{p.content}</p>
                  <div className="mt-2 flex gap-2">
                    <Button size="sm" onClick={() => void run(() => api.acceptMemory(p.id))}>
                      <CheckIcon />
                      {t("memory.accept")}
                    </Button>
                    <Button size="sm" variant="outline" onClick={() => void run(() => api.deleteMemory(p.id))}>
                      <XIcon />
                      {t("memory.reject")}
                    </Button>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        )}

        {notes && active.length === 0 && !draft && (
          <p className="rounded-lg border border-dashed px-4 py-6 text-center text-sm text-muted-foreground">
            {t("memory.empty", { name: agent.name })}
          </p>
        )}
        {core.length > 0 && (
          <section className="grid grid-cols-[minmax(0,1fr)] gap-2">
            <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("memory.core")}</h4>
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">{core.map(entry)}</ul>
          </section>
        )}
        {other.length > 0 && (
          <section className="grid grid-cols-[minmax(0,1fr)] gap-2">
            <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">{t("memory.notes")}</h4>
            <ul className="grid grid-cols-[minmax(0,1fr)] gap-2">{other.map(entry)}</ul>
          </section>
        )}

        {agent.runtime === "claude" && (
          <Collapsible className="rounded-lg border">
            <CollapsibleTrigger className="group/rt flex w-full items-center gap-2 px-3 py-2 text-left text-sm">
              <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-data-[panel-open]/rt:rotate-90" />
              <span className="font-medium">{t("memory.runtime")}</span>
              <span className="ml-auto text-xs text-muted-foreground">{runtimeFiles?.length ?? "…"}</span>
            </CollapsibleTrigger>
            <CollapsibleContent>
              <div className="grid gap-3 border-t px-3 py-3">
                <p className="text-xs text-muted-foreground">{t("memory.runtimeHint")}</p>
                {runtimeFiles && runtimeFiles.length === 0 && <p className="text-xs text-muted-foreground">{t("memory.runtimeEmpty")}</p>}
                {runtimeFiles?.map((f) => (
                  <div key={`${f.folder}/${f.file}`} className="grid gap-1">
                    <p className="font-mono text-[11px] text-muted-foreground">
                      {shortPath(f.folder)} · {f.file}
                    </p>
                    <div className="rounded-md bg-muted/50 px-3 py-2 text-sm">
                      <MarkdownText text={f.content} />
                    </div>
                  </div>
                ))}
              </div>
            </CollapsibleContent>
          </Collapsible>
        )}
      </div>
    </div>
  );
}

function SourceLink({ source }: { source: string }) {
  const { t } = useTranslation();
  const projects = useStore((s) => s.projects);
  const ref = parseProjectLink(source);
  const project = ref ? projects.find((x) => x.id === ref.projectId) : undefined;
  if (!ref) return null;
  return (
    <button type="button" className="underline-offset-2 hover:underline" onClick={() => openProject(ref.projectId, ref.messageId)}>
      {t("memory.source")}: {project ? (project.kind === "general" ? t("project.general") : project.title) : t("knowledge.deletedProject")}
    </button>
  );
}

function Editor({ draft, setDraft, onSave }: { draft: Draft; setDraft: (d: Draft | null) => void; onSave: () => void }) {
  const { t } = useTranslation();
  return (
    <div className="grid gap-2 rounded-lg border bg-muted/30 p-3">
      <Input
        autoFocus
        placeholder={t("memory.titleLabel")}
        value={draft.title}
        maxLength={120}
        onChange={(e) => setDraft({ ...draft, title: e.target.value })}
      />
      <Textarea
        rows={3}
        placeholder={t("memory.contentLabel")}
        value={draft.content}
        onChange={(e) => setDraft({ ...draft, content: e.target.value })}
      />
      <div className="flex items-center gap-2">
        <SimpleSelect
          className="w-56"
          size="sm"
          value={draft.kind}
          onChange={(v) => v && setDraft({ ...draft, kind: v as MemoryNote["kind"] })}
          options={(["note", "core"] as const).map((k) => ({ value: k, label: t(`memory.kind_${k}`) }))}
        />
        <div className="ml-auto flex gap-2">
          <Button size="sm" variant="outline" onClick={() => setDraft(null)}>
            {t("memory.cancel")}
          </Button>
          <Button size="sm" disabled={!draft.title.trim() || !draft.content.trim()} onClick={onSave}>
            {t("memory.save")}
          </Button>
        </div>
      </div>
    </div>
  );
}
