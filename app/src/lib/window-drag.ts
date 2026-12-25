import { getCurrentWindow } from "@tauri-apps/api/window";

const INTERACTIVE =
  "button, a, input, textarea, select, label, [role=button], [role=tab], [role=menuitem], [contenteditable=true], [data-no-drag]";

/**
 * Lets the user move the window by dragging any empty area of an element with
 * `data-drag` (title bars). Unlike data-drag this also works on
 * child elements such as titles and badges, but never on controls.
 */
export function installWindowDrag(): () => void {
  if (!("__TAURI_INTERNALS__" in window)) return () => undefined;
  const win = getCurrentWindow();
  const onMouseDown = (event: MouseEvent) => {
    if (event.button !== 0) return;
    const target = event.target as HTMLElement | null;
    if (!target?.closest("[data-drag]") || target.closest(INTERACTIVE)) return;
    event.preventDefault();
    if (event.detail === 2) void win.toggleMaximize();
    else void win.startDragging();
  };
  document.addEventListener("mousedown", onMouseDown);
  return () => document.removeEventListener("mousedown", onMouseDown);
}
