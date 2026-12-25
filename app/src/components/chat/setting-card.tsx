import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCheck as CheckIcon, IconEye as EyeIcon, IconNotebook as NotebookPenIcon, IconArrowBackUp as Undo2Icon, IconUserCog as UserCogIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { SettingPart } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { ApiError, api } from "@/lib/api";
import { cn } from "@/lib/utils";

/** An agent changed the project instructions or its own system prompt: what changed, and undo. */
export function SettingCard({ part, messageId, agentName }: { part: SettingPart; messageId: string; agentName: string }) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const what = part.target === "instructions" ? "instructions" : "systemPrompt";

  const revert = async () => {
    setBusy(true);
    try {
      await api.revertSetting(messageId, part.id);
      toast.success(t("setting.reverted"));
    } catch (error) {
      const reason = error instanceof ApiError ? error.message : "";
      if (reason === "changed_since") toast.error(t(`setting.changedSince_${what}`));
      else toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  const Icon = part.target === "instructions" ? NotebookPenIcon : UserCogIcon;
  return (
    <div className={cn("grid max-w-md gap-2 rounded-lg border p-3 text-sm", part.reverted ? "bg-muted/20" : "bg-muted/30")}>
      <div className="flex items-start gap-2">
        <Icon className="mt-0.5 size-4 shrink-0 text-muted-foreground" />
        <span className={cn("font-medium", part.reverted && "text-muted-foreground line-through")}>
          {t(`setting.${what}_${part.change}`, { name: agentName })}
        </span>
      </div>
      {part.reverted ? (
        <p className="inline-flex items-center gap-1.5 text-xs text-muted-foreground">
          <CheckIcon className="size-3.5" />
          {t("setting.revertedNote")}
        </p>
      ) : (
        <div className="flex flex-wrap gap-2">
          <Button size="sm" variant="outline" onClick={() => setOpen(true)}>
            <EyeIcon />
            {t("setting.view")}
          </Button>
          <Button size="sm" variant="outline" disabled={busy} onClick={() => void revert()}>
            <Undo2Icon />
            {t("setting.undo")}
          </Button>
        </div>
      )}
      <Dialog open={open} onOpenChange={setOpen}>
        <DialogContent className="sm:max-w-2xl">
          <DialogHeader>
            <DialogTitle>{t(`setting.title_${what}`)}</DialogTitle>
            <DialogDescription>{t("setting.legend")}</DialogDescription>
          </DialogHeader>
          <Diff before={part.before ?? ""} after={part.after ?? ""} />
        </DialogContent>
      </Dialog>
    </div>
  );
}

/** Line diff (longest common subsequence): removed lines red, added green, the rest plain. */
function Diff({ before, after }: { before: string; after: string }) {
  const { t } = useTranslation();
  const lines = diffLines(before, after);
  if (lines.length === 0) return <p className="text-sm text-muted-foreground">{t("setting.empty")}</p>;
  return (
    <div className="max-h-[60vh] overflow-auto rounded-md border bg-muted/20 py-2 font-mono text-xs leading-relaxed">
      {lines.map((line, i) => (
        <div
          key={i}
          className={cn(
            "whitespace-pre-wrap break-words px-3",
            line.kind === "add" && "bg-emerald-500/15 text-emerald-900 dark:text-emerald-200",
            line.kind === "del" && "bg-red-500/15 text-red-900 line-through decoration-red-900/40 dark:text-red-200",
          )}
        >
          <span className="mr-2 select-none text-muted-foreground">{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}</span>
          {line.text || " "}
        </div>
      ))}
    </div>
  );
}

type DiffLine = { kind: "same" | "add" | "del"; text: string };

export function diffLines(before: string, after: string): DiffLine[] {
  const a = before ? before.split("\n") : [];
  const b = after ? after.split("\n") : [];
  // Texts are short (instructions, prompts), so the plain O(n·m) table is fine.
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: DiffLine[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push({ kind: "same", text: a[i]! });
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push({ kind: "del", text: a[i++]! });
    else out.push({ kind: "add", text: b[j++]! });
  }
  while (i < a.length) out.push({ kind: "del", text: a[i++]! });
  while (j < b.length) out.push({ kind: "add", text: b[j++]! });
  return out;
}
