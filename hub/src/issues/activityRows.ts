/** Results arrive newest first. The creation event sits before the loaded rows.
 * Fold it with the older changes and keep comments in their original order. */
export function activityRows<T extends { entry: { kind: string } }>(results: readonly T[], expanded: boolean) {
  const changes = results.filter(({ entry }) => entry.kind === 'change');
  const earlier = changes.length > 1 ? changes.length : 0;
  const showCreation = expanded || !earlier;
  const rows = results.filter((row) => showCreation || row.entry.kind !== 'change' || row === changes[0]);
  return { earlier, showCreation, rows: rows.reverse() };
}
