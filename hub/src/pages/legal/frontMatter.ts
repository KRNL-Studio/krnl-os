/** The front matter at the top of each page is for what's true?, which keeps these pages checked. Readers never see it.
 *  A Windows checkout can turn the line endings into CRLF, hence the `\r?`. */
export const withoutFrontMatter = (md: string) => md.replace(/^---\r?\n[\s\S]*?\r?\n---(?:\r?\n)+/, '');
