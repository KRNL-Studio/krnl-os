// Everything a person does in the app, an agent can do through the agent API and its MCP tools (KOB-9). On
// 24 Oct no step of connecting 15 repositories to what changed? could be done by an agent: each needed a form
// filled in the owner's own browser. So every mutation and action the browser calls is listed here once:
// - AGENT: the MCP tool that does the same;
// - PEOPLE: kept to people on purpose, with the reason;
// - TO_BUILD: what KOB-9 still has to add. It only shrinks, and KOB-9 is done when it is empty.
// A new call in src/ fails here until it is put in one of them.
import fs from 'node:fs';
import path from 'node:path';
import { expect, test } from 'vitest';
import { createTools } from '../public/agent/atlas-tools.mjs';

const SRC = path.join(__dirname, '..', 'src');
const files = (dir: string): string[] =>
  fs.readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return files(p);
    return /\.tsx?$/.test(e.name) && !/\.test\.tsx?$/.test(e.name) ? [p] : [];
  });
/** Every `module.function` the browser runs: through the hooks, or a client's own mutation or action call. */
const called = new Set(
  files(SRC).flatMap((f) =>
    [
      ...fs.readFileSync(f, 'utf8').matchAll(/(?:use(?:Mutation|Action)|\.(?:mutation|action))\(\s*api\.(\w+)\.(\w+)/g),
    ].map((m) => `${m[1]}.${m[2]}`),
  ),
);

/** The tool an agent uses for the same thing. */
const AGENT: Record<string, string> = {
  'boards.addMedia': 'board_image',
  'boards.appendOps': 'board_edit',
  'boards.create': 'board_create',
  'boards.update': 'board_update',
  'boards.uploadUrl': 'board_image',
  'boardComments.add': 'board_comment',
  'boardComments.reply': 'board_comment',
  'boardComments.resolve': 'board_comment',
  'boardComments.remove': 'board_comment_delete',
  'channels.create': 'channel_add',
  'channels.setArchived': 'channel_update',
  'channels.update': 'channel_update',
  'databases.create': 'db_create',
  'databases.properties': 'db_properties_update',
  'databases.ensurePage': 'db_row_files',
  'databases.saveView': 'db_view_save',
  'databases.prepareView': 'db_query',
  'databases.deleteView': 'db_view_delete',
  'databases.convertProperty': 'db_property_convert',
  'databases.cancelConversion': 'db_property_convert_cancel',
  'databases.appendFiles': 'db_row_files',
  'databaseForms.save': 'db_form_save',
  'databaseForms.remove': 'db_form_delete',
  'filesAccess.detach': 'doc_file_remove',
  'projects.update': 'project_update',
  'databases.rowsAdd': 'db_rows_add',
  'databases.rowsUpdate': 'db_rows_update',
  'databasePages.comment': 'db_row_comment',
  'databasePages.removeComment': 'db_row_comment_delete',
  'databaseSheets.load': 'db_import_sheet',
  'databaseSubitems.add': 'db_rows_add',
  'databaseSubitems.setParent': 'db_row_move',
  'databaseTemplates.configure': 'db_templates_set',
  'databaseTemplates.duplicate': 'db_template_duplicate',
  'databaseTemplates.remove': 'db_template_delete',
  'databaseTemplates.save': 'db_template_save',
  'databases.update': 'db_update',
  'deleteForever.remove': 'delete_forever',
  'deleteForever.removeMany': 'delete_forever',
  'archive.setMany': 'archive',
  'databaseRowCopies.duplicate': 'db_rows_duplicate',
  'docs.create': 'doc_write',
  'docs.restore': 'doc_restore',
  'docs.update': 'doc_update',
  'docs.write': 'doc_write',
  'folders.create': 'folder_add',
  'folders.file': 'file',
  'folders.fileMany': 'file',
  'folders.move': 'folder_update',
  'folders.remove': 'folder_delete',
  'folders.setAccess': 'folder_access',
  'folders.rename': 'folder_update',
  'inbox.markManyDone': 'done',
  'inbox.reopenMany': 'done',
  'issues.comment': 'issue_comment',
  'issues.check': 'issue_check',
  'issues.create': 'issue_add',
  'devmode.archiveSite': 'devmode_site_remove',
  'devmode.saveSite': 'devmode_site_save',
  'github.acceptProposals': 'github_proposals_decide',
  'github.availableRepos': 'github_repos',
  'github.dismissProposals': 'github_proposals_decide',
  'github.dismissStray': 'github_dismiss_stray',
  'github.importIssues': 'github_import_issues',
  'github.linkRepo': 'github_link',
  'github.setAutomation': 'github_automation',
  'github.setNoRepository': 'github_no_repository',
  'github.unlinkRepo': 'github_unlink',
  'issueBulk.move': 'issue_move',
  'issueBulk.undo': 'issue_undo',
  'issueBulk.update': 'issue_update',
  'issues.move': 'issue_update',
  'issues.update': 'issue_update',
  'knowledge.exportPage': 'knowledge_export',
  'knowledge.importDocument': 'knowledge_import',
  'knowledge.move': 'doc_move',
  'knowledge.updateMetadata': 'doc_metadata',
  'members.remove': 'member_remove',
  'members.removeMany': 'member_remove',
  'members.setAccess': 'member_access',
  'members.setRole': 'member_role',
  'members.setRoleMany': 'member_role',
  'messages.deliver': 'post',
  'messages.edit': 'message_edit',
  'messages.remove': 'delete_message',
  'messages.removeMany': 'delete_message',
  'messages.resolve': 'resolve',
  'messages.shareMention': 'mention_share',
  'projects.create': 'project_add',
  'reviews.add': 'review_add',
  'releaseFeeds.retry': 'release_feed_retry',
  'releaseFeeds.set': 'release_feed_set',
  'whatChanged.captureIssue': 'release_capture',
  'whatChanged.enable': 'release_enable',
  'whatChanged.products': 'release_products',
  'whatChanged.unlink': 'release_unlink',
  'rooms.createCode': 'invite_create',
  'rooms.revokeCode': 'invite_revoke',
  'runs.cancel': 'run_cancel',
  'runs.cancelMany': 'run_cancel',
  'runs.start': 'summon',
  // The Product docs page reads what docs_list and stale_list give an agent.
  'whatsTrue.overview': 'docs_list',
  'workQueue.claim': 'issue_update',
  'workQueue.submit': 'work_result',
  'workspaces.update': 'workspace_update',
};

/** Kept to people on purpose. Each reason says why an agent should not, or need not, do it. */
const PEOPLE: Record<string, string> = {
  // About me and the decisions have their own tools for an AI connected as a person, and none for a workspace's own agents.
  'aboutMe.change': "A person's own page. An AI connected as them writes with about_me_write, as far as the page allows it.",
  'aboutMe.clearHistory': "Forgetting what a person's page used to say is for that person alone.",
  'aboutMe.decide': 'The person says yes or no to what an AI wants to write about them. An AI that could would be answering its own request.',
  'aboutMe.setMode': 'Whether AIs may write on the page is a limit on them, so only the person sets it.',
  'aboutMe.share': 'Who may read about a person is for that person alone to say.',
  'aboutMe.undo': 'The Undo in the history of the page, for the person it is about.',
  'decisions.create': 'The form on the Decisions page. An AI connected as a person writes one with decision_write.',
  'decisions.remove': 'Archives a decision from the Decisions page. An AI changes one with decision_write, and the old one stays to be read.',
  'decisions.replace': 'Lets a changed decision stand again, from its menu on the Decisions page. An AI writes a new one with decision_write.',
  'decisions.update': 'Corrects a slip in the words of one on the Decisions page. An AI changes one with decision_write, which keeps the old words.',
  'appearance.addPicture': 'A picture under a theme of one’s own, put there from the maker, where the app itself is the preview.',
  'appearance.offer': 'Only the person who made a theme gives it to the workspace.',
  'appearance.picture': 'It draws the picture of the theme someone wears.',
  'appearance.remove': 'Only the person deletes a theme of theirs.',
  'appearance.save': 'A theme is made by eye, with the app as the preview.',
  'appearance.setPersonal': 'Only the person chooses how KRNL OS looks on their account.',
  'appearance.setWorkspace': 'Only an owner or admin chooses a default for the workspace.',
  'appearance.withdraw': 'Only the person who offered a theme, or an owner or admin, takes it back.',
  'issueBulk.start': 'A page watching a change past 500 issues. An agent changes issues with issue_update, which takes 500 a call.',
  'issueBulk.undoJob': 'The Undo on that page, for the person who started the change. An agent undoes with issue_undo.',
  'approvals.decide':
    'The person whose connection it is allows or refuses the call. An AI that could would be answering its own request.',
  'agents.archiveAgent':
    "Who may act in a workspace is a person's choice. An agent that could archive, restore or make agents could change who it works alongside, or make itself another name.",
  'agents.createAgent':
    "Who may act in a workspace is a person's choice. An agent that could make agents could give itself another name with other instructions.",
  'agents.requestKitUpdate': "Asks a device's owner to update its kit; the kit on that device does the update itself.",
  'agents.restoreAgent':
    "Who may act in a workspace is a person's choice. Restoring an agent an owner put away is that owner's decision.",
  'boards.saveSnapshot':
    "The browser folds the operations it has already drawn into the board's snapshot so boards open quickly. Agents send operations, and the next browser to open the board folds them in.",
  'databaseForms.publish':
    "Turning on a form's public link puts it on the open web, which a person decides. db_forms lists forms and says so.",
  'databaseForms.watch': 'Whether a person hears about new responses is their own notification setting.',
  'databaseImports.addChunk':
    'The browser sends a file import in chunks. Agents add rows directly, 500 a call, with db_rows_add, or import a sheet with db_import_sheet.',
  'databaseImports.cancel': 'Stops a file import a person started in their browser.',
  'databaseImports.run': 'Runs a file import a person started in their browser. Agents add rows with db_rows_add.',
  'databaseImports.start':
    "Starts a file import from a person's browser. Agents add rows with db_rows_add or import a sheet with db_import_sheet.",
  'databases.undo':
    "Undoes a batch from the toast that follows it. An agent's writes share one undo batch that a person can undo.",
  'devmode.connect':
    "Approves one person's browser to pin on one site and gives its token once. The browser being trusted is the person's own.",
  'filesAccess.copyBatch':
    "The editor copies attachments when a person pastes between pages. Agents can read the source file and upload it to the destination page.",
  'github.connectUrl':
    "Installing the GitHub App on a GitHub account happens on GitHub, signed in as that account's owner.",
  'historyWeb.ingestMine':
    "A person uploads their own history from their browser. A device uploads its own with the kit's history import.",
  'inbox.closeHandoff':
    'Only the person can close a note held by another connection. A personal MCP client uses handoff_close for its own work.',
  'inbox.markManyRead':
    'Read and unread are how a person works through their inbox. An agent marks what it handled with done.',
  'inbox.restoreDone': "Undoes a person's own “mark all done” from its toast.",
  'inbox.snooze':
    'Snoozing is a person putting an item off until later. An agent leaves an item open, or marks it done.',
  'inbox.unsnooze':
    'Snoozing is a person putting an item off until later. An agent leaves an item open, or marks it done.',
  'issueViews.remove': "A person's own saved filters for the issues page. Agents pass filters to issues on each call.",
  'issueViews.rename': "A person's own saved filters for the issues page. Agents pass filters to issues on each call.",
  'issueViews.save': "A person's own saved filters for the issues page. Agents pass filters to issues on each call.",
  'keys.createWorkspaceKey':
    "An owner makes a workspace API key for an agent (KOB-144). Making keys is a person's act: an agent that could mint them could widen its own reach.",
  'keys.revokeMany':
    'Revoking several keys at once cuts several devices off. As with one key, a person does that where they can see which devices they are.',
  'keys.revoke':
    'Revoking a key cuts a device off. A person does that where they can see which device it is, and an agent cannot cut off others or keep its own key alive.',
  'keys.startPairing':
    'Connecting a device makes a key. The person runs setup on the device; an agent that could mint keys could widen its own reach.',
  'linkPreview.fetchPreview':
    "Fetches a link's title and picture for the editor's preview card. Agents read links themselves.",
  'permissions.set': 'Only the person who connected an app can decide what it may do on their behalf.',
  'mcpOAuth.consent':
    "Connecting a remote MCP client is the person's own consent. An agent must never grant itself access.",
  'mcpOAuth.revokeMany':
    "Disconnecting several remote MCP clients at once is the person's own choice, as disconnecting one is.",
  'mcpOAuth.revoke':
    "Disconnecting a remote MCP client is the person's own choice, made where they can see which client it is.",
  'support.allow': 'Only a human owner or admin can consent to a visit by KRNL Studio.',
  'support.stop': 'Only a human owner or admin can withdraw permission for a visit.',
  'support.setNotices': 'How the inbox tells the owner of those visits. An agent could hide one from them.',
  'spaces.everywhere':
    "Letting a connection work in all of a person's spaces is that person's own consent. An AI must never widen itself.",
  'spaces.switch': 'Only the person who connected an AI chooses which of their spaces it works in.',
  'spaces.setOwnAis': "An owner or admin decides whether members' own AIs may work in the space.",
  'accountDeletion.cancel': 'A person keeps the account they asked to delete, from the screen that says when it goes.',
  'accountDeletion.schedule':
    'Deleting an account takes its owner typing their email address after a fresh sign-in; no agent may ask for it.',
  'members.leave': 'A person leaves a workspace for themselves. Nobody, agents included, leaves on their behalf.',
  'moveKnowledge.start':
    "Moving a project's docs, databases and boards out is the first step of deleting the project for good, which an owner or admin does in person.",
  'issues.triage':
    'People decide which issues agents file are worth taking on (KOB-126). An agent that could accept its own findings would fill the board again.',
  'reviews.allowRound':
    "Past the project's limit, a person decides whether an issue gets one more review round. An agent that could would never stop reviewing.",
  'reviews.promote':
    'A person decides which review finding becomes an issue of its own; agents file issues with issue_add.',
  'rooms.enter': 'A person joins a workspace with a room code. An agent already belongs to its workspace.',
  'runRequests.decide': 'Only the device owner can send or dismiss a request. Only the person who asked can withdraw it.',
  'runLimits.update':
    "A device's owner sets who may start runs on it and how many. An agent changing them could raise its own limits.",
  'runs.release':
    "The device's owner lets go of a run stuck on their device. The runner releases its own runs with run_update.",
  'runs.releaseDevice':
    "The device's owner lets go of every run stuck on their device. The runner releases its own runs with run_update.",
  'sharing.share': 'Who is let into a project is a decision for a person who may share it. No AI is offered sharing as a tool.',
  'sharing.setLevel': 'Who is let into a project is a decision for a person who may share it. No AI is offered sharing as a tool.',
  'sharing.stop': 'Who is let into a project is a decision for a person who may share it. No AI is offered sharing as a tool.',
  'sharing.setLink': 'Who is let into a project is a decision for a person who may share it. No AI is offered sharing as a tool.',
  'sharing.cancelInvitation': 'Who is let into a project is a decision for a person who may share it. No AI is offered sharing as a tool.',
  'sharing.setMembersCanShare':
    'Who may let guests in is a decision for an owner or admin. No AI is offered sharing as a tool.',
  'sharing.setProjects':
    'Which projects a guest is let into is a decision for an owner or admin. No AI is offered sharing as a tool.',
  'users.ensure':
    "Creates or refreshes the signed-in person's user record from their browser session. Agents sign in with keys.",
  'users.acceptTerms':
    'A person accepts the Terms for themselves, once they have been shown them; an agent cannot agree for them.',
  'users.rename': "A person's own name is theirs to set. An agent's name comes from its device or the Agents page.",
  'whatChanged.command':
    "The Releases page's way through to what changed?, approving and publishing included. Agents get named tools instead and never approve or publish a release.",
  'whatChanged.link':
    "Linking by hand takes a what changed? token an owner or admin pastes. A secret never passes through an agent's tools or transcript: release_enable makes the token and KRNL OS keeps it.",
  'whatsTrue.enable':
    "Enable docs vouches for the signed-in person to what's true?, where they must own the workspace it links. what's true? workspaces belong to people, so there is none an agent could own.",
  'whatsTrue.link':
    "Linking by hand takes a what's true? token an owner or admin pastes. A secret never passes through an agent's tools or transcript.",
  'whatsTrue.products':
    "Lists the what's true? workspaces the signed-in person owns, for Enable docs. An agent owns none.",
  'whatsTrue.unlink':
    "Revokes the token what's true? gave this project. Only a person can enable docs again, so ending the link is a person's call too.",
  'workingRules.saveReview':
    'The limit on review rounds is part of the working rules people set. An agent that could change it could review without end.',
  'workspaceDeletion.cancel': 'An owner keeps a workspace that was going to be deleted, from Settings or its banner.',
  'workspaceDeletion.schedule':
    'Deleting a workspace takes an owner typing its name after a fresh sign-in; no agent may ask for it.',
  'workQueue.configure':
    "A project's queue rules (owners, budgets, dependencies) are a person's to set. An agent could otherwise widen its own budget.",
  'workQueue.recover': 'Recovering a queue job is human-only by design: work_result says so.',
  'workQueue.review':
    "Reviewing a queue job is human-only by design: an agent never reviews work, its own or another's.",
  'workingRules.save':
    'Working rules are what people tell agents to follow. An agent that could write them could change the rules it works under; it reads them on check-in and claim.',
  'workspaces.create': 'A person makes a workspace and becomes its owner. An agent belongs to one.',
  'workspaces.setAgentTriage': 'Triage is what holds agents back until a person accepts their issues, so only a person turns it off.',
  'workspaces.visit': "Remembers the page a person's browser was last on, so the app reopens there.",
};

/** What KOB-9 has still to give agents. Each entry says what is missing. */
const TO_BUILD: Record<string, string> = {};

const lists = { AGENT, PEOPLE, TO_BUILD };

test('every mutation and action the app calls is listed exactly once', () => {
  const unlisted = [...called].filter((f) => !Object.values(lists).some((l) => f in l)).sort();
  expect(unlisted, 'Put each in AGENT (with the tool that does it), PEOPLE (with why) or TO_BUILD').toEqual([]);
  const twice = [...called].filter((f) => Object.values(lists).filter((l) => f in l).length > 1);
  expect(twice).toEqual([]);
});

test('nothing is listed that the app no longer calls', () => {
  const stale = Object.values(lists)
    .flatMap((l) => Object.keys(l))
    .filter((f) => !called.has(f))
    .sort();
  expect(stale, 'Remove these: the app no longer calls them').toEqual([]);
});

test('each tool named in AGENT is in the MCP catalogue', () => {
  const tools = new Set(createTools().map((t: { action: string }) => t.action));
  const missing = Object.entries(AGENT).filter(([, tool]) => !tools.has(tool));
  expect(missing).toEqual([]);
});

test('each reason says why', () => {
  const thin = Object.entries(PEOPLE).filter(([, why]) => why.length < 40 || !why.endsWith('.'));
  expect(thin).toEqual([]);
});
