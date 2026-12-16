/** The final line ending in a Markdown file does not count towards the document limit. */
export function markdownLength(text: string) {
  return text.length - (text.endsWith('\r\n') ? 2 : text.endsWith('\n') ? 1 : 0);
}
