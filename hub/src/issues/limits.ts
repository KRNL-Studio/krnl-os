/** What the server keeps of a new issue's title (trimmed) and description. It cuts anything longer
 *  (`createIssue` in convex/issues.ts, `create` in krnl-api's issues.rs), so the dialog says so before it is sent. */
export const TITLE_MAX = 300;
export const DESCRIPTION_MAX = 50_000;
