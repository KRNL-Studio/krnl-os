/**
 * A database form posts its responses as a member of kind agent with no agent record, named `Form: <form name>`
 * (`saveFormFor` in convex/databaseForms.ts, and the core's database_forms.rs). It is not an agent: no list shows
 * it as one, and no picker offers it to be assigned, chosen or mentioned.
 */
export function isFormIdentity(member: { kind: string; agent?: unknown }): boolean {
  return member.kind === 'agent' && !member.agent;
}

/** An agent someone made, which has its agent record: not a form. */
export function isAgent(member: { kind: string; agent?: unknown }): boolean {
  return member.kind === 'agent' && !!member.agent;
}

/**
 * The same test for the lean mention lists (`members.mentionable`, `docs.mentionable`), which carry no agent record
 * so that they do not run again on every agent heartbeat. There a form is known by the name it is always given.
 */
export function isFormCandidate(candidate: { kind: string; name: string }): boolean {
  return candidate.kind === 'agent' && candidate.name.startsWith('Form: ');
}

/** Members as a database's person cells take them: a form's identity still names the rows it sent, but no picker
 *  offers it (`form`, in databases/Cell.tsx and BulkActions.tsx). */
export function cellMembers(rows: { member: { _id: string; name: string; kind: string; agent?: unknown } }[] | undefined) {
  return (rows ?? []).map((m) => ({ id: m.member._id, name: m.member.name, ...(isFormIdentity(m.member) ? { form: true } : {}) }));
}
