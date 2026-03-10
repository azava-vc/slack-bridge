/**
 * Convert standard markdown to Slack's mrkdwn format.
 *
 * Differences handled:
 * - **bold** -> *bold*
 * - *italic* (single asterisk) -> _italic_
 * - ~~strike~~ -> ~strike~
 * - [text](url) -> <url|text>
 * - # headings -> *headings* (bold, since Slack has no headings)
 * - Leaves code blocks and inline code untouched
 */
export function markdownToSlack(text: string): string {
  // Split on code blocks and inline code so we don't transform inside them
  const parts: { text: string; isCode: boolean }[] = [];
  let remaining = text;

  // Match fenced code blocks and inline code
  const codePattern = /(```[\s\S]*?```|`[^`\n]+`)/g;
  let lastIndex = 0;
  let match: RegExpExecArray | null;

  while ((match = codePattern.exec(remaining)) !== null) {
    if (match.index > lastIndex) {
      parts.push({ text: remaining.slice(lastIndex, match.index), isCode: false });
    }
    parts.push({ text: match[0], isCode: true });
    lastIndex = match.index + match[0].length;
  }
  if (lastIndex < remaining.length) {
    parts.push({ text: remaining.slice(lastIndex), isCode: false });
  }

  return parts
    .map((part) => (part.isCode ? part.text : transformMarkdown(part.text)))
    .join("");
}

function transformMarkdown(text: string): string {
  // Links: [text](url) -> <url|text>
  text = text.replace(/\[([^\]]+)\]\(([^)]+)\)/g, "<$2|$1>");

  // Bold: **text** -> *text*  (must come before italic)
  text = text.replace(/\*\*(.+?)\*\*/g, "*$1*");

  // Italic: remaining single *text* -> _text_
  // Only match single * that aren't part of ** (already converted above)
  text = text.replace(/(?<!\*)\*(?!\*)(.+?)(?<!\*)\*(?!\*)/g, "_$1_");

  // Strikethrough: ~~text~~ -> ~text~
  text = text.replace(/~~(.+?)~~/g, "~$1~");

  // Headings: lines starting with # -> bold
  text = text.replace(/^#{1,6}\s+(.+)$/gm, "*$1*");

  return text;
}
