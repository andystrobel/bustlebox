import type { ReactNode } from "react";
import { Label } from "@/components/ui/label";
import { cn } from "@/lib/utils";

/** A form field in the settings: visible label above, optional hint below. */
export function SettingsField({
  id,
  label,
  hint,
  action,
  children,
}: {
  id?: string;
  label: string;
  hint?: ReactNode;
  /** Small control on the label's right, e.g. a "scan again" button. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="grid gap-1.5">
      <div className="flex min-h-5 items-center gap-2">
        <Label htmlFor={id}>{label}</Label>
        {action && <div className="ml-auto">{action}</div>}
      </div>
      {children}
      {hint && <p className="text-xs text-muted-foreground">{hint}</p>}
    </div>
  );
}

/** A titled group inside a settings page. */
export function SettingsCard({
  title,
  description,
  icon,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  icon?: ReactNode;
  className?: string;
  children?: ReactNode;
}) {
  return (
    <section className={cn("grid gap-3 rounded-xl border p-4", className)}>
      {(title || description) && (
        <div className="flex gap-3">
          {icon && <div className="mt-0.5 shrink-0 text-muted-foreground [&_svg]:size-4">{icon}</div>}
          <div className="grid gap-1">
            {title && <h3 className="text-sm font-medium">{title}</h3>}
            {description && <p className="text-xs leading-relaxed text-muted-foreground">{description}</p>}
          </div>
        </div>
      )}
      {children}
    </section>
  );
}
