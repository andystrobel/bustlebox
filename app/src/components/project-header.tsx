import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconFolder as FolderIcon, IconList as ListIcon, IconMessageCircle as MessageCircleIcon, IconDots as MoreHorizontalIcon, IconNotebook as NotebookPenIcon, IconX as XIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { Agent, Project } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { StatusDot } from "@/components/status-dot";
import { ProjectDeleteDialog, ProjectMenuItems } from "@/components/project-menu";
import { api, openExternal, pickFolder } from "@/lib/api";
import { formatTime, shortPath, projectTitle } from "@/lib/format";
import { MarkdownText } from "@/components/chat/message-parts";
import { setInstructionsProject, setRenamingProject, setSummaryProject, useStore } from "@/lib/store";
import { ProjectInstructionsDialog } from "@/components/project-instructions";

export function ProjectHeader({ project, agent }: { project: Project; agent: Agent }) {
  const { t } = useTranslation();
  const renaming = useStore((s) => s.renamingProjectId === project.id);
  const setRenaming = (on: boolean) => setRenamingProject(on ? project.id : null);
  const [title, setTitle] = useState(project.title);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const showSummary = useStore((s) => s.summaryProjectId === project.id);
  const [summarizing, setSummarizing] = useState(false);
  const { i18n } = useTranslation();

  const summarizeNow = async () => {
    setSummarizing(true);
    try {
      await api.summarize(project.id);
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setSummarizing(false);
    }
  };

  // Start rename with the current title, e.g. after a rename from the sidebar.
  useEffect(() => {
    if (renaming) setTitle(project.title);
  }, [renaming, project.title]);
  // A project has a folder only when the user gives it one (repository, client files).
  const folder = project.folder;
  const folderLabel = folder ? shortPath(folder) : t("project.folderNone");
  const isGeneral = project.kind === "general";

  const run = (action: () => Promise<unknown>) =>
    action().catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));

  const commitRename = () => {
    setRenaming(false);
    const next = title.trim();
    if (next && next !== project.title) void run(() => api.updateProject(project.id, { title: next }));
    else setTitle(project.title);
  };

  const chooseFolder = async () => {
    const path = await pickFolder(t("project.chooseFolder"));
    if (path) void run(() => api.updateProject(project.id, { folder: path }));
  };

  return (
    <>
    <div className="flex h-11 shrink-0 items-center gap-2 border-b px-4" data-drag>
      {renaming ? (
        <Input
          autoFocus
          value={title}
          className="h-7 max-w-80"
          onChange={(e) => setTitle(e.target.value)}
          onBlur={commitRename}
          onKeyDown={(e) => {
            if (e.key === "Enter") commitRename();
            if (e.key === "Escape") {
              setTitle(project.title);
              setRenaming(false);
            }
          }}
        />
      ) : (
        <h2 className="truncate text-sm font-medium" onDoubleClick={() => !isGeneral && setRenaming(true)}>
          {projectTitle(project, t)}
        </h2>
      )}
      {/* The project has instructions: visible, one click to read or change them. */}
      {project.instructions && !renaming && (
        <Button
          variant="ghost"
          size="icon-xs"
          className="shrink-0 text-muted-foreground"
          title={t("instructions.title")}
          aria-label={t("instructions.title")}
          onClick={() => setInstructionsProject(project.id)}
        >
          <NotebookPenIcon />
        </Button>
      )}
      {project.activity !== "idle" && (
        <span className="flex items-center gap-1.5 text-xs text-muted-foreground">
          <StatusDot activity={project.activity} />
          {t(`activity.${project.activity}`)}
        </span>
      )}
      <div className="ml-auto flex items-center gap-1">
        <div className="flex rounded-md border p-0.5" role="radiogroup" aria-label={t("chat.view")}>
          {(["timeline", "bubbles"] as const).map((view) => (
            <button
              key={view}
              type="button"
              role="radio"
              aria-checked={(project.view ?? "timeline") === view}
              title={view === "timeline" ? t("chat.viewTimeline") : t("chat.viewBubbles")}
              className={
                "rounded p-1 text-muted-foreground hover:text-foreground aria-checked:bg-muted aria-checked:text-foreground"
              }
              onClick={() => void run(() => api.updateProject(project.id, { view }))}
            >
              {view === "timeline" ? <ListIcon className="size-3.5" /> : <MessageCircleIcon className="size-3.5" />}
            </button>
          ))}
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="sm" className="max-w-72 gap-1.5 text-xs text-muted-foreground max-md:hidden" />}
          >
            <FolderIcon className="size-3.5" />
            <span className="truncate" title={folder ?? undefined}>
              {folderLabel}
            </span>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onClick={() => void chooseFolder()}>{t(folder ? "project.changeFolder" : "project.addFolder")}</DropdownMenuItem>
            {folder && (
              <DropdownMenuItem onClick={() => void openExternal(folder)}>{t("project.openFolder")}</DropdownMenuItem>
            )}
            {folder && (
              <DropdownMenuItem onClick={() => void run(() => api.updateProject(project.id, { folder: null }))}>
                {t("project.resetFolder")}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
        <DropdownMenu>
          <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={t("project.actions")} title={t("project.actions")} />}>
            <MoreHorizontalIcon />
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <ProjectMenuItems project={project} onDelete={() => setConfirmDelete(true)} />
          </DropdownMenuContent>
        </DropdownMenu>
      </div>
      <ProjectDeleteDialog project={project} open={confirmDelete} onOpenChange={setConfirmDelete} />
      <ProjectInstructionsDialog project={project} />
    </div>
    {showSummary && (
      <div className="max-h-[40vh] shrink-0 overflow-y-auto border-b bg-muted/30 px-4 py-3">
        <div className="relative mx-auto max-w-3xl pr-8">
          <Button
            variant="ghost"
            size="icon-sm"
            className="absolute top-0 right-0 text-muted-foreground"
            title={t("knowledge.closeSummary")}
            onClick={() => setSummaryProject(null)}
          >
            <XIcon />
          </Button>
          <p className="mb-2 text-xs text-muted-foreground">{t("knowledge.summaryIntro")}</p>
          {project.summary ? (
            <MarkdownText text={project.summary} />
          ) : (
            <p className="text-sm text-muted-foreground">{t("knowledge.summaryNone")}</p>
          )}
          <div className="mt-2 flex items-center gap-3 text-xs text-muted-foreground">
            {project.summaryAt && <span>{t("knowledge.summaryUpdated", { time: formatTime(project.summaryAt, i18n.language) })}</span>}
            <Button size="sm" variant="outline" disabled={summarizing} onClick={() => void summarizeNow()}>
              {summarizing ? t("knowledge.summarizing") : t("knowledge.summarizeNow")}
            </Button>
          </div>
        </div>
      </div>
    )}
    </>
  );
}
