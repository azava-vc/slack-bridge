const DEFAULT_MAX_LENGTH = 3800;

export function chunkMessage(
  text: string,
  maxLength: number = DEFAULT_MAX_LENGTH
): string[] {
  if (!text || text.length <= maxLength) {
    return [text || ""];
  }

  const chunks: string[] = [];
  let remaining = text;

  while (remaining.length > 0) {
    if (remaining.length <= maxLength) {
      chunks.push(remaining);
      break;
    }

    const slice = remaining.slice(0, maxLength);

    // Check if we're inside an open code block
    const fenceCount = (slice.match(/^```/gm) || []).length;
    const insideCodeBlock = fenceCount % 2 !== 0;

    let splitIndex: number;

    if (insideCodeBlock) {
      // Find the last ``` opening before the limit and split before it
      const lastFence = slice.lastIndexOf("\n```");
      if (lastFence > maxLength * 0.3) {
        splitIndex = lastFence;
      } else {
        // Code block is too large — split at last newline
        splitIndex = slice.lastIndexOf("\n");
        if (splitIndex <= 0) splitIndex = maxLength;
      }
    } else {
      // Try to split at paragraph boundary
      const lastDoubleNewline = slice.lastIndexOf("\n\n");
      if (lastDoubleNewline > maxLength * 0.5) {
        splitIndex = lastDoubleNewline;
      } else {
        // Fall back to single newline
        const lastNewline = slice.lastIndexOf("\n");
        if (lastNewline > maxLength * 0.3) {
          splitIndex = lastNewline;
        } else {
          splitIndex = maxLength;
        }
      }
    }

    chunks.push(remaining.slice(0, splitIndex).trimEnd());
    remaining = remaining.slice(splitIndex).trimStart();
  }

  return chunks;
}
