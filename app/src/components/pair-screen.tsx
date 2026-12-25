import { useState } from "react";
import { useTranslation } from "react-i18next";
import { IconLoader as LoaderIcon, IconShare as ShareIcon } from "@tabler/icons-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { SettingsField } from "@/components/settings-field";
import { ApiError, isIos, isStandalone, pairThisBrowser } from "@/lib/api";

function defaultName(): string {
  const ua = navigator.userAgent;
  if (/iPhone/.test(ua)) return "iPhone";
  if (/iPad/.test(ua)) return "iPad";
  if (/Android/.test(ua)) return "Android";
  return "Browser";
}

/**
 * First start on a phone or in a browser (concept 3.18): pair with the code from
 * the QR code (it arrives in the address as ?pair=…) or type it in.
 */
export function PairScreen() {
  const { t } = useTranslation();
  const params = new URLSearchParams(window.location.search);
  const [code, setCode] = useState(params.get("pair") ?? "");
  const [name, setName] = useState(defaultName());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // iPhone in Safari with a code from the QR code: first onto the home screen (own storage there).
  const [browserAnyway, setBrowserAnyway] = useState(false);
  const iosBrowser = isIos() && !isStandalone() && !!params.get("pair") && !browserAnyway;

  const pair = async (event: React.FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await pairThisBrowser(code, name);
      // Clean address (no code in the history), then start the app.
      window.history.replaceState(null, "", "/");
      window.location.reload();
    } catch (err) {
      const status = err instanceof ApiError ? err.status : 0;
      setError(t(status === 401 || status === 410 ? "pair.wrongCode" : status === 403 ? "pair.notOwner" : "pair.failed"));
      setBusy(false);
    }
  };

  if (iosBrowser) {
    return (
      <div className="flex min-h-dvh items-center justify-center bg-muted/30 px-5 py-10">
        <div className="grid w-full max-w-sm gap-5 rounded-2xl border bg-background p-6 shadow-sm">
          <div className="grid justify-items-center gap-3 text-center">
            <img src="/icon-192.png" alt="" className="size-16 rounded-2xl" />
            <h1 className="text-lg font-medium">{t("pair.iosTitle")}</h1>
            <p className="text-sm text-muted-foreground">{t("pair.iosIntro")}</p>
          </div>
          <ol className="grid list-decimal gap-2 pl-5 text-sm">
            <li>
              {t("pair.iosStep1")} <ShareIcon className="inline size-4 align-text-bottom" />
            </li>
            <li>{t("pair.iosStep2")}</li>
            <li>{t("pair.iosStep3")}</li>
          </ol>
          <p className="text-xs text-muted-foreground">{t("pair.iosNote")}</p>
          <Button variant="ghost" size="sm" onClick={() => setBrowserAnyway(true)}>
            {t("pair.iosBrowser")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="flex min-h-dvh items-center justify-center bg-muted/30 px-5 py-10">
      <form onSubmit={pair} className="grid w-full max-w-sm gap-5 rounded-2xl border bg-background p-6 shadow-sm">
        <div className="grid justify-items-center gap-3 text-center">
          <img src="/icon-192.png" alt="" className="size-16 rounded-2xl" />
          <h1 className="text-lg font-medium">{t("pair.title")}</h1>
          <p className="text-sm text-muted-foreground">{t("pair.intro")}</p>
        </div>
        <SettingsField id="pair-code" label={t("pair.code")} hint={t("pair.codeHint")}>
          <Input
            id="pair-code"
            autoFocus={!code}
            autoCapitalize="characters"
            autoComplete="one-time-code"
            className="text-center font-mono text-lg tracking-widest uppercase"
            value={code}
            onChange={(e) => setCode(e.target.value.toUpperCase())}
          />
        </SettingsField>
        <SettingsField id="pair-name" label={t("pair.name")} hint={t("pair.nameHint")}>
          <Input id="pair-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} />
        </SettingsField>
        {error && <p className="text-sm text-destructive">{error}</p>}
        <Button type="submit" size="lg" disabled={busy || code.trim().length < 6 || !name.trim()}>
          {busy && <LoaderIcon className="animate-spin" />}
          {t("pair.submit")}
        </Button>
      </form>
    </div>
  );
}
