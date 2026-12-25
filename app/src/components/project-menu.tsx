import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconArchive as ArchiveIcon, IconRestore as ArchiveRestoreIcon, IconLink as LinkIcon, IconNotebook as NotebookPenIcon, IconRepeat as RepeatIcon, IconPencil as PencilIcon, IconScript as ScrollTextIcon, IconTrash as Trash2Icon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { Project } from "@server/protocol.ts";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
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
import { Checkbox } from "@/components/ui/checkbox";
import { api } from "@/lib/api";
import { copyLink, projectLink, projectName } from "@/lib/links";
import { editRoutine, getState, openProject, setInstructionsProject, setRenamingProject, setSummaryProject, useStore } from "@/lib/store";

/**
 * Actions on a project. Used by the ⋯ menu in the project header and by the
 * right-click menu in the sidebar, so both always offer the same entries.
 */
export function ProjectMenuItems({ project, onDelete }: { project: Project; onDelete: () => void }) {
  const { t } = useTranslation();
  const isGeneral = project.kind === "general";
  const run = (action: () => Promise<unknown>) =>
    void action().catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));

  return (
    <>
      <DropdownMenuItem
        onClick={() => {
          const owner = getState().agents.find((a) => a.id === project.agentId)?.name;
          void copyLink(projectLink(project.id), projectName(project, owner, t("project.general")))
            .then(() => toast.success(t("knowledge.linkCopied")))
            .catch((error) => toast.error(t("errors.generic", { error: (error as Error).message })));
        }}
      >
        <LinkIcon />
        {t("knowledge.copyLink")}
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => {
          openProject(project.id);
          setInstructionsProject(project.id);
        }}
      >
        <NotebookPenIcon />
        {t("instructions.menu")}
      </DropdownMenuItem>
      <DropdownMenuItem onClick={() => editRoutine(project.agentId, { id: "new", projectId: project.id })}>
        <RepeatIcon />
        {t("routines.forProject")}
      </DropdownMenuItem>
      <DropdownMenuItem
        onClick={() => {
          openProject(project.id);
          setSummaryProject(project.id);
        }}
      >
        <ScrollTextIcon />
        {t("knowledge.showSummary")}
      </DropdownMenuItem>
      {!isGeneral && (
        <>
          <DropdownMenuItem
            onClick={() => {
              openProject(project.id);
              // Let the header mount before it switches into edit mode.
              setTimeout(() => setRenamingProject(project.id), 0);
            }}
          >
            <PencilIcon />
            {t("project.rename")}
          </DropdownMenuItem>
          {project.status === "active" ? (
            <DropdownMenuItem onClick={() => run(() => api.updateProject(project.id, { status: "archived" }))}>
              <ArchiveIcon />
              {t("project.archive")}
            </DropdownMenuItem>
          ) : (
            <DropdownMenuItem onClick={() => run(() => api.updateProject(project.id, { status: "active" }))}>
              <ArchiveRestoreIcon />
              {t("project.unarchive")}
            </DropdownMenuItem>
          )}
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={onDelete}>
            <Trash2Icon />
            {t("project.delete")}
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

export function ProjectDeleteDialog({
  project,
  open,
  onOpenChange,
}: {
  project: Project;
  open: boolean;
  onOpenChange: (open: boolean) => void;
}) {
  const { t } = useTranslation();
  const allRoutines = useStore((s) => s.routines);
  const routines = allRoutines.filter((r) => r.projectId === project.id);
  // Off every time the dialog opens: deleting the folder is always a fresh, explicit choice.
  const [withFolder, setWithFolder] = useState(false);
  const change = (next: boolean) => {
    if (next) setWithFolder(false);
    onOpenChange(next);
  };
  const remove = () => {
    const folder = withFolder && !!project.folder;
    void api.deleteProject(project.id, { folder }).catch((error) => {
      const code = (error as Error).message;
      const known = /^folder_(shared|offline|refused|failed)$/.test(code);
      toast.error(known ? t(`project.folderErrors.${code}`) : t("errors.generic", { error: code }));
    });
  };
  return (
    <AlertDialog open={open} onOpenChange={change}>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>{t("project.deleteTitle", { title: project.title })}</AlertDialogTitle>
          <AlertDialogDescription>
            {t("project.deleteBody")}
            {project.folder && !withFolder && ` ${t("project.deleteBodyFolder")}`}
            {routines.length > 0 && (
              <span className="mt-2 block">
                {t("project.deleteBodyRoutines", {
                  count: routines.length,
                  names: routines.map((r) => t("project.quoted", { name: r.name })).join(", "),
                })}
              </span>
            )}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {project.folder && (
          <label
            className={`flex min-w-0 cursor-pointer gap-3 rounded-lg border p-3 text-sm transition-colors ${
              withFolder ? "border-destructive/50 bg-destructive/5" : "border-border"
            }`}
          >
            <Checkbox className="mt-0.5" checked={withFolder} onCheckedChange={(checked) => setWithFolder(checked === true)} />
            <span className="min-w-0 space-y-1">
              <span className="block font-medium">{t("project.deleteFolder")}</span>
              <span className="block font-mono text-xs text-muted-foreground [overflow-wrap:anywhere]">
                {project.folder}
              </span>
              <span className="block text-xs text-muted-foreground">{t("project.deleteFolderHint")}</span>
            </span>
          </label>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel>{t("agent.cancel")}</AlertDialogCancel>
          <AlertDialogAction variant="destructive" onClick={remove}>
            {withFolder && project.folder ? t("project.deleteWithFolder") : t("project.delete")}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
