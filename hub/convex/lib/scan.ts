/**
 * The one way to list rows that a check can refuse: walk an index in order and keep the rows
 * `keep` accepts, up to `limit`. Refused rows (no access, closed, wrong folder) do not count
 * towards the limit, so they cannot push visible rows out of the result.
 *
 * `truncated` says more visible rows may follow: one was found past the limit, or `budget` rows
 * were read first. Pass a budget when most rows could be refused, so the work stays bounded.
 *
 * Taking a fixed number of rows and filtering them afterwards is the mistake this replaces
 * (SEC-13, ISSUE-5, AG-11); the atlas/filter-after-limit lint rule refuses it.
 */
export async function takeVisible<T>(
  rows: AsyncIterable<T>,
  limit: number,
  keep: (row: T) => boolean | Promise<boolean>,
  budget = Infinity,
): Promise<{ rows: T[]; truncated: boolean }> {
  const out: T[] = [];
  let read = 0;
  for await (const row of rows) {
    if (read++ >= budget) return { rows: out, truncated: true };
    if (!(await keep(row))) continue;
    if (out.length === limit) return { rows: out, truncated: true };
    out.push(row);
  }
  return { rows: out, truncated: false };
}
