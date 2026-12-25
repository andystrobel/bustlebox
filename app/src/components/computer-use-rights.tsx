import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { IconCircleCheck as CheckCircle2Icon, IconChevronRight as ChevronRightIcon, IconLoader as LoaderIcon, IconCircleMinus as MinusCircleIcon, IconRefresh as RefreshCwIcon, IconCircleX as XCircleIcon } from "@tabler/icons-react";
import { toast } from "sonner";
import type { HostInfo, PermissionState } from "@server/protocol.ts";
import { Button } from "@/components/ui/button";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { api, openExternal, revealInFinder } from "@/lib/api";
import { thisHostId, useStore } from "@/lib/store";

const ACCESSIBILITY_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility";
const SCREEN_PANE = "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture";

/**
 * Advanced: the macOS rights of a computer's Bustlebox service. Computer Use
 * itself runs through the AI tools' own apps, which ask for their rights
 * themselves; the service only needs them for its own scripts. Accessibility
 * can be requested; screen recording macOS does not let a background service
 * list itself for, so the service app is shown in the Finder to drag it in.
 */
export function ComputerUseRights({ host }: { host: HostInfo }) {
  const { t } = useTranslation();
  const here = useStore((s) => thisHostId(s));
  const [open, setOpen] = useState(false);
  const [state, setState] = useState<PermissionState | null>(null);
  const [busy, setBusy] = useState(false);
  const [outdated, setOutdated] = useState(false);
  const isHere = host.id === here;

  const load = async (request = false) => {
    if (!host.online) return;
    setBusy(true);
    try {
      setState(request ? await api.requestPermissions(host.id) : await api.permissions(host.id));
    } catch (error) {
      // A computer with an older Bustlebox cannot answer this yet.
      if (/unknown method/.test((error as Error).message)) setOutdated(true);
      else toast.error(t("errors.generic", { error: (error as Error).message }));
    } finally {
      setBusy(false);
    }
  };
  useEffect(() => {
    setState(null);
    setOutdated(false);
    if (open) void load();
  }, [host.id, host.online, open]);

  return (
    <Collapsible open={open} onOpenChange={setOpen} className="rounded-lg border">
      <CollapsibleTrigger className="group/rights flex w-full items-center gap-2 px-3 py-2 text-left text-sm">
        <ChevronRightIcon className="size-4 text-muted-foreground transition-transform group-data-[panel-open]/rights:rotate-90" />
        <span className="font-medium">{t("rights.title")}</span>
        <span className="ml-auto text-xs text-muted-foreground">{t("rights.advanced")}</span>
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div className="grid gap-2.5 border-t px-3 py-2.5 text-sm">
          <p className="text-xs leading-relaxed text-muted-foreground">{t("rights.scope")}</p>
          {!host.online ? (
            <p className="text-xs text-muted-foreground">{t("rights.offline", { name: host.name })}</p>
          ) : outdated ? (
            <p className="text-xs text-muted-foreground">{t("rights.outdated", { name: host.name })}</p>
          ) : state && state.screenRecording === null ? null : (
            <>
              <div className="flex items-center gap-2 text-xs">
                <Status value={state?.accessibility} />
                <span>{t("rights.accessibility")}</span>
                {state?.accessibility === false && (
                  <span className="ml-auto flex gap-1">
                    <Button variant="outline" size="xs" disabled={busy} onClick={() => void load(true)}>
                      {t("rights.request")}
                    </Button>
                    {isHere && (
                      <Button variant="ghost" size="xs" onClick={() => void openExternal(ACCESSIBILITY_PANE)}>
                        {t("rights.open")}
                      </Button>
                    )}
                  </span>
                )}
              </div>
              <div className="flex items-center gap-2 text-xs">
                {state?.screenRecording === false ? <MinusCircleIcon className="size-3.5 text-muted-foreground" /> : <Status value={state?.screenRecording} />}
                <span>{t("rights.screenRecording")}</span>
                {state?.screenRecording === false && isHere && (
                  <span className="ml-auto flex gap-1">
                    <Button
                      variant="outline"
                      size="xs"
                      onClick={() => {
                        void openExternal(SCREEN_PANE);
                        void revealInFinder(state.programPath);
                      }}
                    >
                      {t("rights.showInFinder")}
                    </Button>
                  </span>
                )}
              </div>
              {state?.screenRecording === false && (
                <p className="text-xs leading-relaxed text-muted-foreground">
                  {t(isHere ? "rights.screenHowHere" : "rights.screenHowThere", { name: host.name, program: state.program })}
                </p>
              )}
              <Button variant="ghost" size="xs" className="w-fit" disabled={busy} onClick={() => void load()}>
                {busy ? <LoaderIcon className="animate-spin" /> : <RefreshCwIcon />}
                {t("rights.recheck")}
              </Button>
            </>
          )}
        </div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function Status({ value }: { value: boolean | null | undefined }) {
  if (value === undefined || value === null) return <LoaderIcon className="size-3.5 animate-spin text-muted-foreground" />;
  return value ? <CheckCircle2Icon className="size-3.5 text-emerald-600" /> : <XCircleIcon className="size-3.5 text-destructive" />;
}
