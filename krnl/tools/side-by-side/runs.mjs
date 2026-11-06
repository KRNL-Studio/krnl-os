/* runs: the Agents page's list of runs, and stopping and releasing them. As runs.test.ts does, the
   run's person connects a device, rog, whose runner polls as codex@rog, starts a run of it, lists it
   and cancels it, then lets go of what rog is held to.

   If the device, its agent or the run cannot be made on either side, the script stops there rather
   than compare later steps that would send both sides the same broken arguments. No runner claims a
   run here (the agent API's run_claim comes with the runner's port), so `release` and
   `releaseDevice` only meet runs that never started. A run's `order`, `endedAt` and `releasedAt` are
   clock readings that lib.mjs does not normalise yet, so a list naming a run differs on them too. The
   cases that need a second person in the workspace, a restricted folder, or a chain of agents are
   runs.rs's tests. */

import { agent, by, m, missing, q, signIn, step } from './lib.mjs';

const NO_RUN = missing(10014);
const NO_KEY = missing(10018);
const action = (path, args, keep, pick) => step('action', path, args, keep, pick);
// codex@rog, by the device its runner polls from: an earlier script's agents may be listed too.
const agentOf = (v) => {
  const codex = v.find((a) => a.device === 'rog' && a.runner);
  if (!codex) throw new Error(`runLimits:availability named no runner on rog, so runner_poll did not connect codex@rog: ${JSON.stringify(v)}`);
  return codex.agentId;
};

export default [
  q('runs:list', (s) => ({ workspaceId: s.ws })),
  q('runs:list', (s) => ({ workspaceId: s.ws, issueId: s.i1 })),
  // Nothing of that name.
  m('runs:cancel', () => ({ runId: NO_RUN })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [NO_RUN] })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [] })),
  m('runs:release', () => ({ runId: NO_RUN })),
  m('runs:releaseDevice', () => ({ keyId: NO_KEY })),
  // Bad arguments.
  q('runs:list', (s) => ({ workspaceId: s.channel })),
  q('runs:list', (s) => ({ workspaceId: s.ws, issueId: s.ws })),
  q('runs:list', (s) => ({ workspaceId: s.ws, status: 'queued' })),
  m('runs:cancel', (s) => ({ runId: s.i1 })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [s.i1] })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: Array(101).fill(NO_RUN) })),
  m('runs:release', () => ({})),
  m('runs:releaseDevice', (s) => ({ keyId: s.ws })),

  // The device rog, its runner, and a run of codex@rog on it.
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'rog' }), 'rog'),
  agent('runner_poll', (s) => ({ key: s.rog.key, agent: 'codex@rog', args: { agents: ['codex@rog'], device: 'rog' } }), 'polled'),
  q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }), 'codex', agentOf),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: 'Summarize the plan' }), 'run'),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: 'Check the launch list', issueId: s.i1 }), 'issueRun'),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: '   ' })),
  q('runs:list', (s) => ({ workspaceId: s.ws })),
  q('runs:list', (s) => ({ workspaceId: s.ws, issueId: s.i1 })),
  m('runs:cancel', (s) => ({ runId: s.run })),
  // Cancelling it again changes nothing.
  m('runs:cancel', (s) => ({ runId: s.run })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [s.run, s.issueRun, NO_RUN] })),
  q('runs:list', (s) => ({ workspaceId: s.ws })),
  m('runs:release', (s) => ({ runId: s.run })),
  m('runs:releaseDevice', (s) => ({ keyId: s.rog.id })),
  q('runs:list', (s) => ({ workspaceId: s.ws })),

  // Someone in no workspace sees no runs, and stops and releases none.
  signIn('out'),
  by('out', q('runs:list', (s) => ({ workspaceId: s.ws }))),
  by('out', m('runs:cancel', (s) => ({ runId: s.run }))),
  by('out', m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [s.run] }))),
  by('out', m('runs:release', (s) => ({ runId: s.run }))),
  by('out', m('runs:releaseDevice', (s) => ({ keyId: s.rog.id }))),
];
