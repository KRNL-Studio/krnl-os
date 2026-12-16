import { formulaDependencies, parseFormula } from '../../shared/databaseFormula';
import type { Property } from '../../shared/databases';

/**
 * The editor's copy of the checks the server makes when a property is saved (validateProperties in
 * convex/lib/databaseValues.ts and database_values.rs in krnl-api), so a property the server would
 * refuse cannot be added and the reason shows at the field.
 */

/** `base`, or `base 2`, `base 3` and on: the first name no other property has. Case is ignored, as the server ignores it. */
export function freeName(base: string, properties: Property[]) {
  const taken = new Set(properties.map((p) => p.name.toLowerCase()));
  let name = base;
  for (let n = 2; taken.has(name.toLowerCase()); n++) name = `${base} ${n}`;
  return name;
}

/** Why the draft's name cannot be saved, or undefined when it can. */
export function nameProblem(draft: Property, properties: Property[]) {
  if (!draft.name.trim()) return 'Give the property a name.';
  const other = properties.find((p) => p.id !== draft.id && p.name.toLowerCase() === draft.name.toLowerCase());
  if (other) return `Another property is called “${other.name}”. Choose a different name.`;
  // A new or changed name may not be another property's ID, which an agent could read as either.
  const saved = properties.find((p) => p.id === draft.id);
  const owner =
    saved?.name === draft.name ? undefined : properties.find((p) => p.id !== draft.id && p.id === draft.name);
  if (owner) return `“${draft.name}” is the ID of the property ${owner.name}. Choose a different name.`;
  return undefined;
}

/** Why a formula cannot be saved: it does not parse, or it names a property the database does not have. */
export function formulaProblem(draft: Property, properties: Property[]) {
  const formula = draft.settings?.formula;
  if (!formula?.expression.trim()) return undefined;
  try {
    const names = formulaDependencies(parseFormula(formula.expression)).properties;
    if (names.some((name) => name === draft.name || formula.bindings?.[name] === draft.id))
      return 'A formula cannot use its own value.';
    const all = [...properties.filter((p) => p.id !== draft.id), draft];
    const missing = names.find((name) => !all.some((q) => q.name === name || q.id === formula.bindings?.[name]));
    return missing === undefined ? undefined : `No property is called “${missing}”.`;
  } catch (e) {
    return e instanceof Error ? e.message : 'Invalid formula';
  }
}

/** Whether the editor's Add or Save button can send the draft: every field the server requires is filled and valid. */
export function canSave(draft: Property, properties: Property[]) {
  const s = draft.settings;
  if (nameProblem(draft, properties)) return false;
  if (draft.type === 'formula') return !!s?.formula?.expression.trim() && !formulaProblem(draft, properties);
  if (draft.type === 'relation') return !!s?.relation?.databaseId;
  if (draft.type === 'rollup') return properties.some((p) => p.id === s?.rollup?.relationId && p.type === 'relation');
  return true;
}

/** What the draft still needs chosen before it can be saved, said under the field that chooses it. */
export function missingChoice(draft: Property, properties: Property[]) {
  if (draft.type === 'relation' && !draft.settings?.relation?.databaseId) return 'Choose a database';
  if (
    draft.type === 'rollup' &&
    !properties.some((p) => p.id === draft.settings?.rollup?.relationId && p.type === 'relation')
  )
    // With no relation to choose from, the list is empty: the way on is to add one.
    return properties.some((p) => p.type === 'relation') ? 'Choose a relation' : 'Add a relation property first';
  return undefined;
}
