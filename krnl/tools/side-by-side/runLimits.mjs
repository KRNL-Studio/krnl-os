/* runLimits: what the shell asks for on every page, the devices on the Agents page, and changing who
   may start runs on one. As runLimits.test.ts does, the run's person connects a device, rog, whose
   runner polls as codex@rog, then sets who may start runs on it.

   The core has no keys:create yet (T1 ports hub/convex/keys.ts), so there the device is never
   connected. Until it is, the answers that name it differ, and each update of it is refused there for
   want of a key id. The device agentApi.mjs connects shows the same way. The cases that need a
   second person in the workspace, or runs (runs:start), are run_limits.rs's tests. */

import { agent, by, m, mayFail, missing, q, signIn } from './lib.mjs';

const NO_KEY = missing(10018);
const NO_MEMBER = missing(10009);
const settings = { allowed: [], dailyLimit: 20, overrides: [] };
const update = (change) => m('runLimits:update', (s) => ({ keyId: s.rog?.id, settings: { ...settings, ...change(s) } }));

export default [
  q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 })),
  q('runLimits:availability', (s) => ({ workspaceId: s.ws })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws, refreshAt: 0 })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws })),
  // A device that is no longer connected.
  m('runLimits:update', () => ({ keyId: NO_KEY, settings })),
  m('runLimits:update', (s) => ({ keyId: NO_KEY, settings: { ...settings, allowed: [s.me], overrides: [{ memberId: s.me, limit: null }], push: [] } })),
  // Bad arguments.
  m('runLimits:update', (s) => ({ keyId: s.ws, settings })),
  m('runLimits:update', () => ({ keyId: NO_KEY, settings: { allowed: [], overrides: [] } })),
  m('runLimits:update', (s) => ({ keyId: NO_KEY, settings: { ...settings, overrides: [{ memberId: s.me }] } })),
  m('runLimits:update', (s) => ({ keyId: NO_KEY, settings: { ...settings, levels: [{ memberId: s.me, level: 'admin' }] } })),
  m('runLimits:update', () => ({ keyId: NO_KEY, settings: { ...settings, extra: true } })),
  q('runLimits:availability', (s) => ({ workspaceId: s.channel })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws, refreshAt: '0' })),

  // The device rog, and its runner.
  mayFail(m('keys:create', (s) => ({ workspaceId: s.ws, label: 'rog' }), 'rog')),
  agent('runner_poll', (s) => ({ key: s.rog?.key, agent: 'codex@rog', args: { agents: ['codex@rog'], device: 'rog' } })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws })),
  q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 })),
  // The owner is always allowed, so leaving everyone out changes nothing for them.
  update(() => ({ dailyLimit: 0 })),
  update((s) => ({ allowed: [s.me], dailyLimit: 5, agentDailyLimit: 40, push: [s.me] })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws })),
  // An older tab sends no agents' limit, push or levels, and they stay as they were.
  update(() => ({ dailyLimit: 7 })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws })),
  // Refusals.
  update(() => ({ dailyLimit: -1 })),
  update(() => ({ dailyLimit: 1.5 })),
  update(() => ({ agentDailyLimit: 1001 })),
  update(() => ({ allowed: [NO_MEMBER] })),
  update(() => ({ overrides: [{ memberId: NO_MEMBER, limit: 2 }] })),
  update(() => ({ push: [NO_MEMBER] })),
  update(() => ({ levels: [{ memberId: NO_MEMBER, level: 'chat' }] })),
  q('runLimits:devices', (s) => ({ workspaceId: s.ws })),

  // Someone in no workspace is told of no agents and no devices, and changes none.
  signIn('out'),
  by('out', q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }))),
  by('out', q('runLimits:devices', (s) => ({ workspaceId: s.ws }))),
  by('out', m('runLimits:update', () => ({ keyId: NO_KEY, settings }))),
  by('out', m('runLimits:update', (s) => ({ keyId: s.rog?.id, settings }))),
];
