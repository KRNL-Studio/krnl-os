/* The agent API's message changes. The agent posts first, then edits, resolves and deletes its
   messages. Hidden and archived channels, another author, a run and bad arguments keep the same
   refusals and their order. Each fixture belongs to this script. */

import { agent, by, m, mayFail, NO_MESSAGE, q, signIn, step } from './lib.mjs';

const BOT = 'Message Bot';
const OTHER = 'Other Message Bot';
const VIEW = { chat: 'view', issues: 'view', docs: 'view', boards: 'view', agents: 'none' };
const call = (action, args = () => ({}), { name = BOT, key = (s) => s.agentKey, keep, pick } = {}) =>
  agent(action, (s) => ({ key: key(s), agent: name, args: args(s) }), keep, pick);
const post = (text, keep, extra = () => ({}), name = BOT) =>
  call('post', (s) => ({ text, ...extra(s) }), { name, keep, pick: (v) => v.result.id });
const inRun = { key: (s) => s.msgRunToken };

export default [
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Message actions' }), 'agentKey', (v) => v.key)),
  post('Draft', 'msgMine'),
  post('Someone else wrote this', 'msgTheirs', () => ({}), OTHER),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'msgBot', (v) => v.find((x) => x.name === BOT).id),
  m('messages:send', (s) => ({ channelId: s.general, body: 'A person wrote this' }), 'msgHuman'),
  m('messages:send', (s) => ({ channelId: s.general2, body: 'Another workspace' }), 'msgAway'),
  call('message_edit', (s) => ({ id: s.msgMine, text: `Ready for @${s.name}` })),
  call('message_edit', (s) => ({ id: s.msgTheirs, text: 'Changed' })),
  call('message_edit', (s) => ({ id: s.msgHuman, text: 'Changed' })),
  call('message_edit', (s) => ({ id: s.msgMine, text: '   ' })),
  call('message_edit', (s) => ({ id: s.msgMine, text: 'x'.repeat(20001) })),
  // The core holds the trimmed app limit, rather than refusing the untrimmed input.
  call('message_edit', (s) => ({ id: s.msgMine, text: ` ${'x'.repeat(20000)} ` })),
  call('resolve', (s) => ({ id: s.msgMine })),
  call('resolve', (s) => ({ id: s.msgHuman })),
  call('delete_message', (s) => ({ id: s.msgTheirs })),
  call('delete_message', (s) => ({ id: s.msgHuman })),
  call('delete_message', (s) => ({ id: s.msgMine })),
  call('delete_message', (s) => ({ id: s.msgMine })),

  // Each wrapper's required reference, text type and limit, missing id and workspace boundary.
  ...['delete_message', 'resolve', 'message_edit', 'mention_share'].flatMap((action) => {
    const field = action === 'mention_share' ? 'message' : 'id';
    return [
      call(action),
      call(action, () => ({ [field]: 7 })),
      call(action, () => ({ [field]: 'x'.repeat(20001) })),
      call(action, () => ({ [field]: NO_MESSAGE, text: 'Changed', member: 'Nobody' })),
      call(action, (s) => ({ [field]: s.msgAway, text: 'Changed', member: s.name })),
    ];
  }),
  call('message_edit', (s) => ({ id: s.msgTheirs })),
  call('message_edit', (s) => ({ id: s.msgTheirs, text: 7 })),
  call('mention_share', (s) => ({ message: s.msgHuman })),
  call('mention_share', (s) => ({ message: s.msgHuman, member: 7 })),
  call('mention_share', (s) => ({ message: s.msgHuman, member: 'x'.repeat(101) })),
  call('mention_share', (s) => ({ message: s.msgHuman, member: 'Nobody' })),
  call('mention_share', (s) => ({ message: s.msgHuman, member: s.name })),
  post('Hello', 'msgGeneralMention'),
  call('message_edit', (s) => ({ id: s.msgGeneralMention, text: `Hello @${s.name}` })),
  call('mention_share', (s) => ({ message: s.msgGeneralMention, member: s.name })),

  // Several messages, each checked once, with skips and list validation.
  post('Duplicate one', 'msgOne'),
  post('Duplicate two', 'msgTwo'),
  call('delete_message', (s) => ({ ids: [s.msgOne, s.msgTwo, s.msgOne, s.msgHuman, NO_MESSAGE] })),
  call('delete_message', () => ({ ids: [] })),
  call('delete_message', (s) => ({ id: s.msgHuman, ids: [s.msgHuman] })),
  call('delete_message', () => ({ id: null, ids: null })),
  call('delete_message', () => ({ ids: null })),
  call('delete_message', () => ({ ids: [7] })),
  call('delete_message', (s) => ({ ids: Array(101).fill(s.msgHuman) })),
  post('A root', 'msgRoot'),
  post('A reply', 'msgReply', (s) => ({ reply_to: s.msgRoot })),
  call('delete_message', (s) => ({ id: s.msgRoot })),
  call('message_edit', (s) => ({ id: s.msgRoot, text: 'Back again' })),
  call('delete_message', (s) => ({ ids: [s.msgRoot, s.msgReply] })),

  // A project of our own, so other scripts may change Launch without affecting this one.
  m('projects:create', (s) => ({ workspaceId: s.ws, name: 'Message tests' }), 'msgProject'),
  m('folders:create', (s) => ({ projectId: s.msgProject, name: 'Leadership' }), 'msgFolder'),
  m('channels:create', (s) => ({ workspaceId: s.ws, projectId: s.msgProject, folderId: s.msgFolder, name: 'plans' }), 'msgChannel'),
  m('rooms:createCode', (s) => ({ workspaceId: s.ws }), 'msgInvite', (v) => v.display),
  signIn('msgsam'),
  by('msgsam', m('rooms:enter', (s) => ({ code: s.msgInvite }))),
  by('msgsam', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'msgSam', (v) => v.me)),
  signIn('msgpriya'),
  by('msgpriya', m('rooms:enter', (s) => ({ code: s.msgInvite }))),
  by('msgpriya', q('workspaces:get', (s) => ({ workspaceId: s.ws }), 'msgPriya', (v) => v.me)),
  m('members:setRole', (s) => ({ memberId: s.msgPriya._id, role: 'admin' })),
  by('msgpriya', mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'Member message device' }), 'msgMemberKey', (v) => v.key))),
  m('members:setRole', (s) => ({ memberId: s.msgPriya._id, role: 'member' })),
  call('checkin', () => ({}), { name: 'Member Message Bot', key: (s) => s.msgMemberKey }),
  q('members:mentionable', (s) => ({ workspaceId: s.ws }), 'msgMemberBot', (v) => v.find((x) => x.name === 'Member Message Bot').id),
  m('folders:setAccess', (s) => ({ folderId: s.msgFolder, members: [s.msgBot, s.msgPriya._id, s.msgMemberBot] })),
  post('Budget draft', 'msgPrivate', () => ({ project: 'Message tests', channel: 'plans' })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: `Can @${s.msgSam.name} review this?` })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: `Can @${s.msgSam.name} review this again?` })),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: s.msgSam.name }), { name: 'Member Message Bot', key: (s) => s.msgMemberKey }),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: s.msgPriya.name })),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: s.msgSam.name })),
  q('workspaces:get', (s) => ({ workspaceId: s.ws })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: `Hello @${OTHER}` })),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: OTHER })),

  // View alone cannot resolve, edit or delete, and a hidden folder is refused before ownership.
  m('members:setAccess', (s) => ({ memberId: s.msgBot, projectId: s.msgProject, perms: VIEW })),
  call('resolve', (s) => ({ id: s.msgPrivate })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: 'Changed' })),
  call('delete_message', (s) => ({ id: s.msgPrivate })),
  call('delete_message', (s) => ({ ids: [s.msgPrivate] })),
  m('members:setAccess', (s) => ({ memberId: s.msgBot, projectId: s.msgProject, perms: null })),
  m('folders:setAccess', (s) => ({ folderId: s.msgFolder, members: [] })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: 'Changed' })),
  call('resolve', (s) => ({ id: s.msgPrivate })),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: s.msgSam.name })),
  m('folders:setAccess', (s) => ({ folderId: s.msgFolder, members: [s.msgBot] })),
  m('channels:setArchived', (s) => ({ channelId: s.msgChannel, archived: true })),
  call('resolve', (s) => ({ id: s.msgPrivate })),
  call('message_edit', (s) => ({ id: s.msgPrivate, text: 'Changed' })),
  call('mention_share', (s) => ({ message: s.msgPrivate, member: OTHER })),
  call('delete_message', (s) => ({ id: s.msgPrivate })),

  // A run cannot delete for good or share channel access. The device's ordinary token still can.
  post('Kept during a run', 'msgKept'),
  step('action', 'runs:start', (s) => ({ agentId: s.msgBot, prompt: 'Check the message tests' }), 'msgRun'),
  call('run_claim', (s) => ({ id: s.msgRun, device: 'messages', runner: 'sbs', hold: true, levels: true }), { keep: 'msgRunToken', pick: (v) => v.result.token }),
  call('delete_message', (s) => ({ id: s.msgKept }), inRun),
  call('delete_message', (s) => ({ ids: [s.msgKept] }), inRun),
  call('mention_share', (s) => ({ message: s.msgGeneralMention, member: s.name }), inRun),
  call('run_update', (s) => ({ id: s.msgRun, status: 'done' })),
  call('delete_message', (s) => ({ ids: [s.msgKept, s.msgGeneralMention] })),
];
