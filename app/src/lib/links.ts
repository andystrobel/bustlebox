/**
 * bustlebox://project/<id> and bustlebox://project/<id>?message=<id> (concept 3.12).
 * Links from before the rename (bustlebox://topic/…) still open.
 */
export const PROJECT_LINK_PATTERN = /bustlebox:\/\/(?:project|topic)\/[\w-]+(?:\?message=[\w-]+)?/g;

export function projectLink(projectId: string, messageId?: string): string {
  return messageId ? `bustlebox://project/${projectId}?message=${messageId}` : `bustlebox://project/${projectId}`;
}

export function parseProjectLink(link: string): { projectId: string; messageId?: string } | null {
  const match = link.match(/^bustlebox:\/\/(?:project|topic)\/([\w-]+)(?:\?message=([\w-]+))?$/);
  if (!match) return null;
  return { projectId: match[1]!, ...(match[2] ? { messageId: match[2] } : {}) };
}

export async function copyText(text: string): Promise<void> {
  await navigator.clipboard.writeText(text);
}

/**
 * Matches a project link, optionally already wrapped as a Markdown link
 * `[title](bustlebox://…)`. Group 1 is the bare link.
 */
export const MARKDOWN_PROJECT_LINK_PATTERN = new RegExp(
  `\\[(?:[^\\]\\\\\\n]|\\\\.)*\\]\\((${PROJECT_LINK_PATTERN.source})\\)|(${PROJECT_LINK_PATTERN.source})`,
  "g",
);

/** Readable name of a project for link titles: its title, or "Owner · General". */
export function projectName(project: { kind: string; title: string } | undefined, ownerName: string | undefined, generalName: string): string {
  if (!project) return "";
  const name = project.kind === "general" ? `${ownerName ?? ""} · ${generalName}` : project.title;
  return name.replace(/\s+/g, " ").trim();
}

/** First line of a message, without Markdown markers, shortened for a link title. */
export function messageSnippet(text: string, max = 60): string {
  const line = text
    .replace(/```[\s\S]*?```/g, " ")
    .split("\n")
    .map((l) => l.replace(/^\s*(?:#{1,6}\s|>\s?|[-*+]\s|\d+\.\s)/, "").replace(/[*_`~]|!?\[([^\]]*)\]\([^)]*\)/g, (m, label) => label ?? "").trim())
    .find(Boolean) ?? "";
  return line.length > max ? `${line.slice(0, max - 1).trimEnd()}…` : line;
}

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
const escapeMarkdown = (s: string) => s.replace(/([\\[\]])/g, "\\$1");

/**
 * Copies a link so it pastes as a link with a title: Markdown `[title](link)` as
 * plain text (editors, notes, chats) and an HTML anchor for rich-text apps.
 * bustlebox:// is no web address, so most apps would not link the bare string.
 */
export async function copyLink(link: string, title: string): Promise<void> {
  const label = title.trim() || link;
  const markdown = `[${escapeMarkdown(label)}](${link})`;
  const html = `<a href="${escapeHtml(link)}">${escapeHtml(label)}</a>`;
  try {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/plain": new Blob([markdown], { type: "text/plain" }),
        "text/html": new Blob([html], { type: "text/html" }),
      }),
    ]);
  } catch {
    // No ClipboardItem (older WebViews) or no permission for rich content: plain Markdown.
    await navigator.clipboard.writeText(markdown);
  }
}
