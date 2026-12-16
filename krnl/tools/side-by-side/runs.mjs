/* runs: the Agents page's list of runs, and stopping and releasing them. As runs.test.ts does, the
   run's person connects a device, lab, whose runner polls as codex@lab, starts a run of it, lists it
   and cancels it, then lets go of what lab is held to. lab, not rog: runLimits.mjs runs first and
   has already given codex@rog to its own device.

   No runner claims a run here, so release and releaseDevice only meet runs that never started
   (KOB-358). Cases that need a second person, a restricted folder, or a chain of agents are in
   runs.rs's tests.

   agentLive:runnerWatch, the runner's live view of its device's work, is compared here beside the
   runs it lists: refused for a wrong key and before lab's agent has called, then lab's queued runs
   as they are started and cancelled. Its cancelled list needs a run a runner claimed, so that part is
   agent_live.rs's tests. */

import assert from 'node:assert/strict';
import { agent, by, m, missing, q, signIn, step } from './lib.mjs';

const NO_RUN = missing(10014);
const NO_KEY = missing(10018);
const action = (path, args, keep, pick) => step('action', path, args, keep, pick);
// codex@lab, by the device its runner polls from: an earlier script's agents may be listed too.
const agentOf = (v) => v.find((a) => a.device === 'lab' && a.runner)?.agentId;
const watch = () => q('agentLive:runnerWatch', (s) => ({ token: s.lab.key, agent: 'codex@lab', device: 'lab' }));

// Check the raw lists before the comparison replaces each engine's clock readings.
const listRuns = (forIssue, status, keep) =>
  q('runs:list', (s) => ({ workspaceId: s.ws, ...(forIssue ? { issueId: s.i1 } : {}) }), keep, (rows, s) => {
    const runs = rows.map((row) => row.run);
    assert.deepEqual(runs.map((run) => run._id), forIssue ? [s.issueRun] : [s.issueRun, s.run], 'newest run first');
    for (const [i, run] of runs.entries()) {
      assert.equal(run.status, status);
      assert.ok(Number.isFinite(run.order) && Number.isFinite(run._creationTime), 'run has both clock readings');
      if (i > 0) {
        assert.ok(runs[i - 1].order > run.order && runs[i - 1]._creationTime > run._creationTime, 'later run has later clock readings');
      }
      assert.equal(Object.hasOwn(run, 'releasedAt'), false, 'a run never claimed has no release stamp');
      assert.equal(Object.hasOwn(run, 'heartbeatAt'), false, 'a run never claimed has no heartbeat');
      if (status === 'cancelled') {
        assert.ok(Number.isFinite(run.endedAt) && run.endedAt >= Math.floor(run._creationTime), 'cancellation stamped the run');
      } else {
        assert.equal(Object.hasOwn(run, 'endedAt'), false, 'a queued run has no end stamp');
      }
    }
    const ended = runs.map((run) => run.endedAt);
    if (keep === 'releasedRuns') assert.deepEqual(ended, s.cancelledRuns, 'release preserved the cancellation stamps');
    return ended;
  });

export default [
  q('agentLive:runnerWatch', () => ({ token: 'atlas_wrong', agent: 'codex@lab', device: 'lab' })),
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

  // The device lab, its runner, and a run of codex@lab on it.
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'lab' }), 'lab'),
  // Not before codex@lab has called once.
  watch(),
  agent('runner_poll', (s) => ({ key: s.lab.key, agent: 'codex@lab', args: { agents: ['codex@lab'], device: 'lab' } })),
  watch(),
  q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }), 'codex', agentOf),
  // A second device, shed, whose run waits at the end of this script. Its agent is found here, before
  // any run has started: once runs have started, availability gives each agent's allowance with a
  // reset time taken from its runs, a clock reading lib.mjs does not normalise.
  m('keys:create', (s) => ({ workspaceId: s.ws, label: 'shed' }), 'shed'),
  agent('runner_poll', (s) => ({ key: s.shed.key, agent: 'codex@shed', args: { agents: ['codex@shed'], device: 'shed' } })),
  q('runLimits:availability', (s) => ({ workspaceId: s.ws, refreshAt: 0 }), 'shedAgent', (v) =>
    v.find((a) => a.device === 'shed' && a.runner)?.agentId,
  ),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: 'Summarize the plan' }), 'run'),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: 'Check the launch list', issueId: s.i1 }), 'issueRun'),
  action('runs:start', (s) => ({ agentId: s.codex, prompt: '   ' })),
  // A project of the other workspace takes no run, though its owner asks: the run would carry its name.
  action('runs:start', (s) => ({ agentId: s.codex, prompt: 'Read the plan', projectId: s.away })),
  watch(),
  listRuns(false, 'queued', 'queuedRuns'),
  listRuns(true, 'queued', 'queuedIssueRuns'),
  m('runs:cancel', (s) => ({ runId: s.run })),
  // Cancelling it again changes nothing.
  m('runs:cancel', (s) => ({ runId: s.run })),
  m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [s.run, s.issueRun, NO_RUN] })),
  watch(),
  listRuns(false, 'cancelled', 'cancelledRuns'),
  m('runs:release', (s) => ({ runId: s.run })),
  m('runs:releaseDevice', (s) => ({ keyId: s.lab.id })),
  listRuns(false, 'cancelled', 'releasedRuns'),

  // Someone in no workspace sees no runs, and stops and releases none.
  signIn('out'),
  by('out', q('runs:list', (s) => ({ workspaceId: s.ws }))),
  by('out', m('runs:cancel', (s) => ({ runId: s.run }))),
  by('out', m('runs:cancelMany', (s) => ({ workspaceId: s.ws, runIds: [s.run] }))),
  by('out', m('runs:release', (s) => ({ runId: s.run }))),
  by('out', m('runs:releaseDevice', (s) => ({ keyId: s.lab.id }))),

  // A run waiting for a device whose key is revoked never starts: it ends, and whoever asked hears
  // why (KOB-199). TS: hub/convex/keys.ts:234
  action('runs:start', (s) => ({ agentId: s.shedAgent, prompt: 'Tidy the notes' }), 'waiting'),
  m('keys:revoke', (s) => ({ keyId: s.shed.id })),
  q('inbox:list', (s) => ({ workspaceId: s.ws })),
];
