import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { cn } from "@/lib/utils";

/** Base UI cannot select null; the empty value is mapped to this sentinel. */
const NONE = "__none__";

export interface Option {
  value: string | null;
  label: string;
  disabled?: boolean;
}

export function SimpleSelect({
  value,
  onChange,
  options,
  className,
  size,
  id,
  ariaLabel,
  renderValue,
}: {
  value: string | null;
  onChange: (value: string | null) => void;
  options: Option[];
  className?: string;
  size?: "sm" | "default";
  id?: string;
  ariaLabel?: string;
  /** What the closed field shows, if not the option's label (e.g. shorter). */
  renderValue?: (value: string | null) => string;
}) {
  const items = options.map((o) => ({ value: o.value ?? NONE, label: o.label }));
  return (
    <Select
      items={items}
      value={value ?? NONE}
      onValueChange={(v) => onChange(v === NONE || v == null ? null : String(v))}
    >
      <SelectTrigger id={id} size={size} aria-label={ariaLabel} className={cn("w-full", className)}>
        {renderValue ? <SelectValue>{(v: unknown) => renderValue(v === NONE || v == null ? null : String(v))}</SelectValue> : <SelectValue />}
      </SelectTrigger>
      {/* As wide as the longest option, at least as wide as the field. */}
      <SelectContent className="w-max max-w-[min(24rem,var(--available-width))] min-w-(--anchor-width)">
        {options.map((o) => (
          <SelectItem key={o.value ?? NONE} value={o.value ?? NONE} disabled={o.disabled}>
            {o.label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}
