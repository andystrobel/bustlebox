import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconWaveform as AudioLinesIcon, IconPhotoPlus as ImagePlusIcon, IconTrash as Trash2Icon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { Agent, ProjectActivity, UserProfile } from "@server/protocol.ts";
import { useStore } from "@/lib/store";
import { Button } from "@/components/ui/button";
import { api, fileUrl } from "@/lib/api";
import { cn } from "@/lib/utils";

const COLORS = [
  "bg-amber-500",
  "bg-sky-500",
  "bg-emerald-500",
  "bg-violet-500",
  "bg-rose-500",
  "bg-teal-500",
  "bg-orange-500",
  "bg-indigo-500",
];

function colorFor(name: string): string {
  let hash = 0;
  for (const char of name) hash = (hash * 31 + char.charCodeAt(0)) | 0;
  return COLORS[Math.abs(hash) % COLORS.length]!;
}

/**
 * Status at the bottom right of an avatar: green dot = ready, blue = waiting for approval,
 * red = error. While the agent works, the dot grows into a small speech bubble with three
 * hopping dots; when it is done, the bubble shrinks back into the dot (index.css).
 */
export function WithStatus({ status, inCall = false, children, className }: { status: ProjectActivity; inCall?: boolean; children: React.ReactNode; className?: string }) {
  // In a voice call the dot becomes a red badge with sound waves (the work shows in the call).
  const working = !inCall && (status === "working" || status === "starting");
  return (
    <span className={cn("relative inline-flex shrink-0", className)} data-working={working || undefined} data-in-call={inCall || undefined}>
      {children}
      {inCall && (
        <span aria-hidden className="call-badge absolute -right-1 -bottom-1 grid size-3 place-items-center rounded-full bg-red-500 text-white ring-[1.5px] ring-sidebar">
          <AudioLinesIcon className="size-2!" stroke={3} />
        </span>
      )}
      <span
        aria-hidden
        className={cn(
          "status-dot absolute -right-px -bottom-px size-[5px] rounded-full ring-[1.5px] ring-sidebar",
          (status === "idle" || working) && "bg-emerald-500",
          status === "waiting_approval" && "bg-sky-500",
          (status === "queued" || status === "offline") && "bg-zinc-400",
          status === "error" && "bg-destructive",
        )}
      />
      <span aria-hidden className="status-typing">
        <i />
        <i />
        <i />
      </span>
    </span>
  );
}

/** The user's own avatar: uploaded picture or initial, squircle like the agents. */
export function UserAvatar({ className, profile: given }: { className?: string; profile?: UserProfile }) {
  const stored = useStore((s) => s.profile);
  const profile = given ?? stored;
  return <AgentAvatar agent={{ name: profile.name || "?", avatar: profile.avatar }} neutral={!profile.name} className={className} />;
}

export function AgentAvatar({
  agent,
  className,
  neutral,
}: {
  agent: Pick<Agent, "name" | "avatar"> | undefined;
  className?: string;
  /** Grey fallback without initial color (e.g. a user without a name). */
  neutral?: boolean;
}) {
  const name = agent?.name ?? "?";
  if (agent?.avatar) {
    return (
      <img
        src={fileUrl({ sha256: agent.avatar })}
        alt=""
        draggable={false}
        className={cn("avatar-squircle size-7 shrink-0 object-cover", className)}
      />
    );
  }
  return (
    <span
      aria-hidden
      className={cn(
        "avatar-squircle inline-flex size-7 shrink-0 items-center justify-center text-[0.7em] font-medium text-white",
        neutral ? "bg-muted text-muted-foreground" : colorFor(name),
        className,
      )}
    >
      {name.slice(0, 1).toUpperCase()}
    </span>
  );
}

/** Crops the image to a centered square and scales it to 256 px (PNG). */
async function squareImage(file: File): Promise<File> {
  const bitmap = await createImageBitmap(file);
  const side = Math.min(bitmap.width, bitmap.height);
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 256;
  const ctx = canvas.getContext("2d")!;
  ctx.imageSmoothingQuality = "high";
  ctx.drawImage(bitmap, (bitmap.width - side) / 2, (bitmap.height - side) / 2, side, side, 0, 0, 256, 256);
  const blob = await new Promise<Blob>((resolve, reject) =>
    canvas.toBlob((b) => (b ? resolve(b) : reject(new Error("image conversion failed"))), "image/png"),
  );
  return new File([blob], "avatar.png", { type: "image/png" });
}

export function AvatarPicker({
  name,
  value,
  onChange,
}: {
  name: string;
  value: string | null;
  onChange: (sha: string | null) => void;
}) {
  const { t } = useTranslation();
  const input = useRef<HTMLInputElement>(null);
  const [busy, setBusy] = useState(false);

  const pick = async (file: File | undefined) => {
    if (!file) return;
    setBusy(true);
    try {
      const ref = await api.upload(await squareImage(file));
      onChange(ref.sha256);
    } catch (error) {
      toast.error(t("chat.uploadFailed", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="flex items-center gap-3">
      <button
        type="button"
        className="group/avatar relative rounded-xl focus-visible:ring-3 focus-visible:ring-ring/50 focus-visible:outline-none"
        title={t("agent.avatarChoose")}
        disabled={busy}
        onClick={() => input.current?.click()}
      >
        <AgentAvatar agent={{ name: name || "?", avatar: value }} className="size-14 text-xl" />
        <span className="avatar-squircle absolute inset-0 flex items-center justify-center bg-black/40 text-white opacity-0 transition-opacity group-hover/avatar:opacity-100">
          <ImagePlusIcon className="size-5" />
        </span>
      </button>
      <div className="grid gap-1">
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => input.current?.click()}>
          {t("agent.avatarChoose")}
        </Button>
        {value && (
          <Button type="button" variant="ghost" size="sm" className="text-muted-foreground" onClick={() => onChange(null)}>
            <Trash2Icon />
            {t("agent.avatarRemove")}
          </Button>
        )}
      </div>
      <input
        ref={input}
        type="file"
        accept="image/png,image/jpeg,image/gif,image/webp"
        className="hidden"
        onChange={(e) => {
          void pick(e.target.files?.[0]);
          e.target.value = "";
        }}
      />
    </div>
  );
}
