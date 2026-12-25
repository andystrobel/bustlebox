import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { SettingsCard } from "@/components/settings-field";
import type { PushPrefs } from "@/lib/api";
import { disablePush, enablePush, pushStatus, pushSupport, savePushPrefs, testPush } from "@/lib/push";

const KINDS: Array<keyof PushPrefs> = ["approvals", "routines", "replies"];

/** Settings → Notifications (phone/browser only): push on or off, and what for. */
export function NotificationsSettings() {
  const { t } = useTranslation();
  const support = pushSupport();
  const [prefs, setPrefs] = useState<PushPrefs | null | undefined>(undefined);
  const [busy, setBusy] = useState(false);
  // One change at a time (the first subscription can take a few seconds).
  const working = useRef(false);

  useEffect(() => {
    if (support !== "ok") return setPrefs(null);
    void pushStatus()
      .then(setPrefs)
      .catch(() => setPrefs(null));
  }, [support]);

  const run = async (work: () => Promise<void>) => {
    if (working.current) return;
    working.current = true;
    setBusy(true);
    try {
      await work();
    } catch (error) {
      console.error("push", error);
      const reason = (error as Error).message;
      toast.error(reason === "denied" ? t("push.denied") : reason === "dismissed" ? t("push.dismissed") : t("errors.generic", { error: reason }));
    } finally {
      working.current = false;
      setBusy(false);
    }
  };

  if (support === "needs-home-screen") {
    return <SettingsCard title={t("push.title")} description={t("push.needsHomeScreen")} />;
  }
  if (support === "unsupported") {
    return <SettingsCard title={t("push.title")} description={t("push.unsupported")} />;
  }

  const on = !!prefs;
  return (
    <div className="grid gap-5">
      <SettingsCard title={t("push.title")} description={t("push.hint")}>
        <label className="flex items-center gap-3 text-sm">
          <Switch
            checked={on}
            disabled={busy || prefs === undefined}
            onCheckedChange={(checked) => void run(async () => setPrefs(checked ? await enablePush() : (await disablePush(), null)))}
          />
          {t("push.enabled")}
        </label>
        {on && (
          <Button
            variant="outline"
            size="sm"
            className="w-fit"
            disabled={busy}
            onClick={() => void run(async () => void (await testPush() ? toast.success(t("push.testSent")) : toast.error(t("push.testFailed"))))}
          >
            {t("push.test")}
          </Button>
        )}
      </SettingsCard>
      {on && (
        <SettingsCard title={t("push.what")}>
          {KINDS.map((kind) => (
            <label key={kind} className="flex items-start gap-3 text-sm">
              <Switch
                className="mt-0.5"
                checked={prefs[kind]}
                disabled={busy}
                onCheckedChange={(checked) =>
                  void run(async () => {
                    const next = { ...prefs, [kind]: checked };
                    await savePushPrefs(next);
                    setPrefs(next);
                  })
                }
              />
              <span className="grid gap-0.5">
                {t(`push.kind_${kind}`)}
                <span className="text-xs leading-relaxed text-muted-foreground">{t(`push.kind_${kind}_hint`)}</span>
              </span>
            </label>
          ))}
        </SettingsCard>
      )}
    </div>
  );
}
