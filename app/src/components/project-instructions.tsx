import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import type { Project } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { api } from "@/lib/api";
import { setInstructionsProject, useStore } from "@/lib/store";

/**
 * Project instructions (like a channel canvas): what every agent in this project
 * should know and follow. They are part of the agents' context automatically.
 */
export function ProjectInstructionsDialog({ project }: { project: Project }) {
  const { t } = useTranslation();
  const open = useStore((s) => s.instructionsProjectId === project.id);
  const [text, setText] = useState(project.instructions ?? "");
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (open) setText(project.instructions ?? "");
  }, [open, project.instructions]);

  const save = async () => {
    setSaving(true);
    try {
      await api.updateProject(project.id, { instructions: text.trim() ? text : null });
      setInstructionsProject(null);
      toast.success(text.trim() ? t("instructions.saved") : t("instructions.removed"));
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setSaving(false);
    }
  };

  return (
    <Dialog open={open} onOpenChange={(next) => !next && setInstructionsProject(null)}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>{t("instructions.title")}</DialogTitle>
          <DialogDescription>{t("instructions.hint")}</DialogDescription>
        </DialogHeader>
        <Textarea
          value={text}
          onChange={(e) => setText(e.target.value)}
          placeholder={t("instructions.placeholder")}
          className="field-sizing-fixed h-64 max-md:h-48"
          maxLength={20_000}
        />
        <p className="text-xs text-muted-foreground">{t("instructions.when")}</p>
        <DialogFooter>
          <Button variant="outline" onClick={() => setInstructionsProject(null)}>
            {t("agent.cancel")}
          </Button>
          <Button disabled={saving || text === (project.instructions ?? "")} onClick={() => void save()}>
            {t("instructions.save")}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
