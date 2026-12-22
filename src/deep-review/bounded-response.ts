export function boundedText(text: string, maxBytes: number): string {
  const bytes = Buffer.from(text, "utf8");
  if (bytes.length <= maxBytes) return text;
  const suffix = "…[truncated]";
  let end = Math.max(0, maxBytes - Buffer.byteLength(suffix, "utf8"));
  // Step back to the start of a character that the limit would split.
  while (end > 0 && ((bytes[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${bytes.toString("utf8", 0, end)}${suffix}`;
}
