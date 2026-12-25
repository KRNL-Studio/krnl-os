import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

/* Some places a theme never touches beyond its colours: sign-in, what an AI asks to be allowed to do, who may see or do what, invites,
   paying and deletes. Each carries `data-guard` (see src/theme/worn.ts). This goes over the whole app and finds them by what they do, so
   a new one without it fails here. */

const files = new Map(
  readdirSync('src', { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.tsx?$/.test(file) && !file.includes('__tests__') && !file.startsWith('backend'))
    .map((file) => [file.replaceAll('\\', '/'), readFileSync(join('src', file), 'utf8')]),
);
const read = (file: string) => files.get(file) ?? '';
const GUARD = /\bdata-guard\b|\bguard=\{|<Front\b/;
const QUESTION = /<AlertDialogContent\b|<ConfirmDialog\b|<Delete(Forever|Many)Dialog\b|\bconfirmAction\(/;

/** Some of these are in a file of their own, and what someone presses is in another. */
const ASKED_IN: Record<string, string> = {
  'inbox/Approvals.tsx approvals.decide': 'today/ApprovalDialog.tsx',
  'chat/optimistic.ts messages.remove': 'chat/ChatView.tsx',
  'chat/optimistic.ts messages.removeMany': 'chat/ChatView.tsx',
  'memory/useAboutMe.ts aboutMe.decide': 'memory/AboutMe.tsx',
  'memory/useAboutMe.ts aboutMe.setMode': 'memory/AboutReaders.tsx',
  'memory/useAboutMe.ts aboutMe.share': 'memory/AboutReaders.tsx',
};
/** What the app asks the core to change, by the file it is asked in. */
const writes = [...files].flatMap(([file, source]) =>
  [...source.matchAll(/(?:use(?:Mutation|Action)|\.(?:mutation|action))\(\s*api\.(\w+\.\w+)/g)].map(([, name]) => ({ file: ASKED_IN[`${file} ${name}`] ?? file, name })),
);

/** What someone agrees to, allows, or hands over. */
const MATTERS =
  /^(approvals|permissions|mcpOAuth|keys|members|rooms|sharing|accountDeletion|workspaceDeletion|runLimits|runRequests|deleteForever)\.|\.\w*(allow|access|connect|invite|terms|token|revoke)|^(agents\.createAgent|runs\.(start|release\w*)|github\.linkRepo|what\w+\.(link|enable)|databaseForms\.publish|aboutMe\.(decide|setMode|share))$/i;
/** These sound like it and are not. */
const FINE: Record<string, string> = {
  'github/MergeBanner.tsx github.linkRepo': 'It ties a repository the workspace already gave to a project. Giving one is in GitHubDialog.',
};

const guarded = (file: string) => GUARD.test(read(file));

describe('a place where something is asked for', () => {
  const asks = writes.filter(({ file, name }) => MATTERS.test(name) && !(`${file} ${name}` in FINE));
  it('is found by what it does', () => {
    // Were a write spelt some other way one day, this would find nothing and say so.
    for (const name of ['approvals.decide', 'runRequests.decide', 'runs.start', 'permissions.set', 'mcpOAuth.consent', 'sharing.share', 'rooms.createCode', 'members.setRole', 'folders.setAccess', 'deleteForever.remove', 'accountDeletion.schedule', 'workspaceDeletion.schedule', 'users.acceptTerms', 'aboutMe.decide', 'aboutMe.setMode', 'aboutMe.share'])
      expect(asks.map((ask) => ask.name)).toContain(name);
  });
  it('carries the guard', () => {
    // `confirmAction` and the delete dialogs are guarded themselves, but only for what they ask.
    const open = asks.filter(({ file, name }) => !guarded(file) && !(/^deleteForever\./.test(name) && QUESTION.test(read(file))));
    expect(open).toEqual([]);
  });
  it('carries it on every dialog it opens, which stands outside the page', () => {
    const PLAIN: Record<string, number> = {
      // The address to copy by hand, and what a reviewer found.
      'agents/ConnectAI.tsx': 1,
      'issues/IssueReviews.tsx': 1,
      // The words an AI is told, to read.
      'memory/AboutReaders.tsx': 1,
    };
    const bare = [...new Set(asks.map(({ file }) => file))].flatMap((file) => {
      const plain = [...read(file).matchAll(/<(?:Dialog|Sheet)Content\b[^>]*/g)].filter(([tag]) => !/\bdata-guard\b/.test(tag)).length;
      return plain === (PLAIN[file] ?? 0) ? [] : [`${file}: ${plain}`];
    });
    expect(bare).toEqual([]);
  });
});

it('a field for a password or a token is in a guarded place', () => {
  const fields = [...files].filter(([, source]) => /type="password"|autoComplete="(current-password|new-password|one-time-code)"/.test(source)).map(([file]) => file);
  expect(fields).toContain('homes/AddHomeDialog.tsx');
  expect(fields.filter((file) => !guarded(file))).toEqual([]);
});

it('signing in is guarded, on the front and in a dialog', () => {
  for (const file of ['pages/SignIn.tsx', 'pages/Join.tsx', 'pages/TermsGate.tsx', 'pages/AccountClosing.tsx']) expect(read(file)).toMatch(/<Front\b/);
  expect(read('shell/Front.tsx')).toContain('data-guard={!inside || undefined}');
  for (const file of ['homes/CloudSignIn.tsx', 'homes/HomesRoot.tsx']) expect(read(file)).toContain('data-guard');
});

it('paying is guarded: KRNL Cloud’s own pages are opened from Settings only, and all of Settings is', () => {
  const pays = [...files].filter(([file, source]) => file !== 'homes/cloud.ts' && /'billing'|checkout_url|planLabel\(/.test(source)).map(([file]) => file);
  expect(pays).toEqual(['pages/SettingsCloud.tsx']);
  expect(read('pages/Settings.tsx')).toContain('<SettingsCloud');
  // The sheet round every section, of the workspace and of a project.
  expect(read('pages/SettingsSection.tsx')).toContain('<div data-guard className="settings-panel"');
  for (const file of ['pages/Settings.tsx', 'pages/ProjectSettings.tsx']) expect(read(file)).toContain('<SettingsSheet');
});

it('every question before a delete is asked in the guarded dialog', () => {
  expect(read('components/ui/alert-dialog.tsx')).toContain('data-guard');
  const deletes = writes.filter(({ name }) => /\.\w*(remove|delete|clear)/i.test(name));
  // No question is asked, because each can be put back or is a word of one's own.
  const UNASKED = ['issues/IssueFilters.tsx issueViews.remove', 'boards/BoardComments.tsx boardComments.remove', 'databases/RowPage.tsx databasePages.removeComment', 'memory/Decided.tsx decisions.remove'];
  const open = deletes.filter(({ file, name }) => !UNASKED.includes(`${file} ${name}`) && !QUESTION.test(read(file)) && !guarded(file));
  expect(open).toEqual([]);
});

it.each([
  // Today and the Inbox answer the same questions.
  'today/Asks', 'today/ApprovalDialog', 'inbox/One', 'inbox/PlainRow', 'agents/RunRequests', 'chat/RunConfirm',
  // These ask through a hook, a bridge or a link, which the search above cannot see.
  'agents/ConnectAI', 'agents/Access', 'homes/ManageHomesDialog', 'pages/SettingsMoveWorkspace', 'pages/SettingsServerDevices', 'connectors/ConnectorsSettings',
])('%s is guarded', (file) => {
  expect(guarded(`${file}.tsx`)).toBe(true);
});
