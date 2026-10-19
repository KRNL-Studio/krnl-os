declare const testOnly: unique symbol;

/**
 * An account the app has confirmed is a test account, just now. Only this package makes
 * them, after `isTestAccount` says yes, so a scenario or sign-in can never be handed a real
 * user's account: a plain object doesn't type-check, and the guard runs on every use.
 */
export interface TestAccount {
  readonly id: string;
  readonly identity: TestIdentity;
  readonly [testOnly]: true;
}

/** One of the people you test as, e.g. "New user", "Paid user", "Admin". */
export interface TestIdentity {
  /** The app's own account id for this test account. */
  id: string;
  label: string;
  description?: string;
}

/** The app's hard guard. Answer from the account's own record (e.g. an `is_test` flag), not from its name. */
export type TestAccountGuard = (accountId: string) => boolean | Promise<boolean>;

export class NotATestAccount extends Error {
  constructor(readonly accountId: string) {
    super(`Refusing: ${accountId} is not a test account`);
    this.name = 'NotATestAccount';
  }
}

export async function confirmTestAccount(identity: TestIdentity, guard: TestAccountGuard): Promise<TestAccount> {
  if ((await guard(identity.id)) !== true) throw new NotATestAccount(identity.id);
  return Object.freeze({ id: identity.id, identity }) as TestAccount;
}
