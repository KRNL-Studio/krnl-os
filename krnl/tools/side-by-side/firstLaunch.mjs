/* The first launch: what the shell asks for before the app has made the person's account
   (users:ensure), as a window can on its first start (KOB-236). Each boot query, by someone with no
   account yet, about the run's workspace and project; then the same once the account exists. */

import { by, q, signIn } from './lib.mjs';

const boot = (who) => [
  by(who, q('users:me', () => ({}))),
  by(who, q('workspaces:mine', () => ({}))),
  by(who, q('workspaces:get', (s) => ({ workspaceId: s.ws }))),
  by(who, q('members:mentionable', (s) => ({ workspaceId: s.ws }))),
  by(who, q('inbox:unreadCount', (s) => ({ workspaceId: s.ws }))),
  by(who, q('inbox:list', (s) => ({ workspaceId: s.ws, done: false }))),
  by(who, q('inbox:snoozed', (s) => ({ workspaceId: s.ws }))),
  by(who, q('presence:room', (s) => ({ roomId: s.ws }))),
  by(who, q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }))),
  by(who, q('issueViews:list', (s) => ({ projectId: s.project }))),
];

export default [...boot('new'), signIn('new'), ...boot('new')];
