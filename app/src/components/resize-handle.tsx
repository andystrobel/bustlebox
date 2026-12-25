import { useCallback, useState } from "react";
import { cn } from "@/lib/utils";

/** A width the user drags, remembered on this computer (localStorage), the same for every project. */
export function useStoredWidth(key: string, fallback: number, min: number, max: number): [number, (w: number) => void, () => void] {
  const clamp = useCallback((w: number) => Math.round(Math.min(max, Math.max(min, w))), [min, max]);
  const [width, setWidthState] = useState(() => {
    const stored = Number(localStorage.getItem(key));
    return stored ? clamp(stored) : fallback;
  });
  const setWidth = useCallback(
    (w: number) => {
      const next = clamp(w);
      setWidthState(next);
      localStorage.setItem(key, String(next));
    },
    [key, clamp],
  );
  const reset = useCallback(() => {
    setWidthState(fallback);
    localStorage.removeItem(key);
  }, [key, fallback]);
  return [width, setWidth, reset];
}

/**
 * A thin grip on the edge of a panel. `edge` is the panel side it sits on:
 * "right" grows to the right (left sidebar), "left" grows to the left (panel
 * on the right). Double-click resets the width.
 */
export function ResizeHandle({
  width,
  onWidth,
  onReset,
  edge,
  label,
  className,
  style,
}: {
  width: number;
  onWidth: (w: number) => void;
  onReset: () => void;
  edge: "left" | "right";
  label: string;
  className?: string;
  style?: React.CSSProperties;
}) {
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (event: React.PointerEvent) => {
    event.preventDefault();
    const startX = event.clientX;
    const start = width;
    const target = event.currentTarget;
    target.setPointerCapture(event.pointerId);
    setDragging(true);
    // No width animation while dragging, and no text selection.
    document.documentElement.dataset.resizing = "true";
    const move = (e: PointerEvent) => onWidth(edge === "right" ? start + (e.clientX - startX) : start - (e.clientX - startX));
    const up = () => {
      setDragging(false);
      delete document.documentElement.dataset.resizing;
      target.removeEventListener("pointermove", move as EventListener);
      target.removeEventListener("pointerup", up);
      target.removeEventListener("pointercancel", up);
    };
    target.addEventListener("pointermove", move as EventListener);
    target.addEventListener("pointerup", up);
    target.addEventListener("pointercancel", up);
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label={label}
      aria-valuenow={width}
      tabIndex={0}
      title={label}
      onPointerDown={onPointerDown}
      onDoubleClick={onReset}
      onKeyDown={(e) => {
        if (e.key === "ArrowLeft") onWidth(width + (edge === "right" ? -16 : 16));
        if (e.key === "ArrowRight") onWidth(width + (edge === "right" ? 16 : -16));
      }}
      style={style}
      className={cn(
        "group/resize z-30 w-2 cursor-col-resize touch-none outline-none",
        "after:absolute after:inset-y-0 after:left-1/2 after:w-px after:-translate-x-1/2 after:bg-transparent after:transition-colors",
        "hover:after:bg-border focus-visible:after:bg-ring",
        dragging && "after:bg-ring",
        className,
      )}
    />
  );
}
