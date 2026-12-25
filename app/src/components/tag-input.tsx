import { useRef, useState, type ClipboardEvent, type KeyboardEvent } from "react";
import { IconX as XIcon } from "@tabler/icons-react";
import { cn } from "@/lib/utils";

/** Why a word was not taken; the caller words the message. */
export type TagRejection = { reason: "duplicate" | "too_long" | "full"; value: string };

/**
 * Words as tags: type, press Enter (or comma), and the word becomes a tag; the × on a tag
 * removes it. Backspace in the empty field removes the last tag. Pasting a list (commas,
 * semicolons or lines) adds every word in it.
 */
export function TagInput({
  value,
  onChange,
  onReject,
  max,
  maxLength,
  placeholder,
  removeLabel,
  disabled,
  "aria-label": ariaLabel,
}: {
  value: string[];
  onChange: (next: string[]) => void;
  onReject?: (rejection: TagRejection) => void;
  max: number;
  maxLength: number;
  placeholder?: string;
  removeLabel: (tag: string) => string;
  disabled?: boolean;
  "aria-label"?: string;
}) {
  const [draft, setDraft] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const full = value.length >= max;

  /** Adds the words (in order); returns whether any was taken. */
  const add = (words: string[]): boolean => {
    const next = [...value];
    for (const raw of words) {
      const word = raw.trim();
      if (!word) continue;
      if (word.length > maxLength) {
        onReject?.({ reason: "too_long", value: word });
        continue;
      }
      if (next.some((t) => t.toLowerCase() === word.toLowerCase())) {
        onReject?.({ reason: "duplicate", value: word });
        continue;
      }
      if (next.length >= max) {
        onReject?.({ reason: "full", value: word });
        break;
      }
      next.push(word);
    }
    if (next.length === value.length) return false;
    onChange(next);
    return true;
  };

  const commit = () => {
    if (!draft.trim()) return;
    add([draft]);
    // A rejected word is cleared too: the message says why, typing it again does not help.
    setDraft("");
  };

  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === "Enter" || event.key === ",") {
      event.preventDefault();
      commit();
    } else if (event.key === "Backspace" && draft === "" && value.length > 0) {
      event.preventDefault();
      onChange(value.slice(0, -1));
    }
  };

  const onPaste = (event: ClipboardEvent<HTMLInputElement>) => {
    const text = event.clipboardData.getData("text");
    if (!/[,;\n]/.test(text)) return;
    event.preventDefault();
    add(text.split(/[,;\n]+/));
  };

  return (
    // A click on the free space focuses the field, like a normal input.
    <div
      className={cn(
        "flex min-h-8 w-full flex-wrap items-center gap-1.5 rounded-lg border border-input bg-transparent px-1.5 py-1 transition-colors focus-within:border-ring focus-within:ring-3 focus-within:ring-ring/50 dark:bg-input/30",
        disabled && "pointer-events-none opacity-50",
      )}
      onClick={() => input.current?.focus()}
    >
      {value.map((tag) => (
        <span key={tag} className="inline-flex h-6 max-w-full items-center gap-0.5 rounded-md bg-muted pr-0.5 pl-2 text-xs font-medium">
          <span className="truncate">{tag}</span>
          <button
            type="button"
            className="grid size-5 shrink-0 place-items-center rounded text-muted-foreground hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 focus-visible:outline-none"
            aria-label={removeLabel(tag)}
            // Keeps the focus in the field: a blur would add a half-typed word mid-click.
            onMouseDown={(event) => event.preventDefault()}
            onClick={(event) => {
              event.stopPropagation();
              onChange(value.filter((t) => t !== tag));
              input.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </button>
        </span>
      ))}
      <input
        ref={input}
        value={draft}
        disabled={disabled || full}
        onChange={(event) => setDraft(event.target.value)}
        onKeyDown={onKeyDown}
        onPaste={onPaste}
        onBlur={commit}
        placeholder={full ? undefined : placeholder}
        aria-label={ariaLabel}
        enterKeyHint="done"
        className="h-6 min-w-24 flex-1 bg-transparent px-1 text-base outline-none placeholder:text-muted-foreground md:text-sm"
      />
    </div>
  );
}
