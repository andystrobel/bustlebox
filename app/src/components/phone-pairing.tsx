import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import QRCode from "qrcode";
import { IconDeviceMobile as SmartphoneIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { SettingsCard } from "@/components/settings-field";
import { api } from "@/lib/api";
import { formatTime } from "@/lib/format";
import { useStore } from "@/lib/store";

/**
 * Pair a phone (concept 3.18, phase 3): a one-time code as QR code. The phone's
 * camera opens the hub's HTTPS address with the code; it pairs as an app
 * device (no agents run on it).
 */
export function PhonePairing() {
  const { t, i18n } = useTranslation();
  const access = useStore((s) => s.server?.remoteAccess);
  const [pairing, setPairing] = useState<{ code: string; expiresAt: number; qr: string } | null>(null);

  // A code is valid for a few minutes; afterwards the QR code disappears.
  useEffect(() => {
    if (!pairing) return;
    const timer = setTimeout(() => setPairing(null), Math.max(0, pairing.expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [pairing]);

  const create = async () => {
    if (!access?.secureUrl) return;
    try {
      const { code, expiresAt } = await api.pairingCode(["app"]);
      const qr = await QRCode.toDataURL(`${access.secureUrl}/?pair=${code}`, { margin: 1, width: 440 });
      setPairing({ code, expiresAt, qr });
    } catch (error) {
      toast.error(t("errors.generic", { error: (error as Error).message }));
    }
  };

  return (
    <SettingsCard icon={<SmartphoneIcon />} title={t("phone.title")} description={t("phone.intro")}>
      {!access?.listening ? (
        <p className="text-xs text-muted-foreground">{t("phone.needsRemote")}</p>
      ) : !access.secureUrl ? (
        <p className="text-xs text-muted-foreground">{t("phone.needsHttps")}</p>
      ) : pairing ? (
        <div className="grid gap-3 sm:grid-cols-[auto_1fr] sm:items-start">
          <img src={pairing.qr} alt={t("phone.qrAlt")} className="size-48 rounded-lg border bg-white p-1" />
          <div className="grid gap-2 text-xs">
            <ol className="list-decimal space-y-1 pl-4 text-muted-foreground">
              <li>{t("phone.step1")}</li>
              <li>{t("phone.step2")}</li>
              <li>{t("phone.step3")}</li>
              <li>{t("phone.step4")}</li>
            </ol>
            <div className="grid gap-0.5">
              <span className="text-muted-foreground">{t("phone.codeLabel")}</span>
              <span className="font-mono text-2xl font-medium tracking-[0.3em] text-foreground select-all">{pairing.code}</span>
            </div>
            <p className="text-muted-foreground">
              {t("phone.manual")} <span className="font-mono">{access.secureUrl}</span>
            </p>
            <p className="text-muted-foreground">{t("phone.valid", { time: formatTime(pairing.expiresAt, i18n.language) })}</p>
          </div>
        </div>
      ) : (
        <Button variant="outline" size="sm" className="w-fit" onClick={() => void create()}>
          {t("phone.create")}
        </Button>
      )}
    </SettingsCard>
  );
}
