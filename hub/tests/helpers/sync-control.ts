// HTTP stand-in for krnl/docs/sync-controls.md. Tests and the browser journey share this response shape.
import type { SyncReply, SyncRequest, SyncStatus } from '../../src/sync/controls';

export const TEST_TOKEN = 'test-local-launch';
export const WORKSPACE = 'sync-workspace';
export const ARTIFACTS = {
  invitation: 'fixture-invitation-' + 'i'.repeat(100),
  request: 'fixture-join-request-' + 'j'.repeat(120),
  welcome: 'fixture-welcome-' + 'w'.repeat(260),
  offer: 'fixture-offer-' + 'o'.repeat(120),
  pairingRequest: 'fixture-pair-request-' + 'p'.repeat(140),
  challenge: 'fixture-challenge-' + 'c'.repeat(180),
  answer: 'fixture-answer-' + 'a'.repeat(230),
  code: '123 456',
  approval: 'fixture-approval-' + 'a'.repeat(360),
  recovery: 'fixture-recovery-' + 'i'.repeat(160),
  recoveryRequest: 'fixture-recovery-request-' + 'r'.repeat(200),
  recoveryWords: 'these are sample words for layout checks only keep your actual recovery words somewhere private and out of shared messages or public places',
};

export const HTTP_ERRORS = {
  unauthorized: 401,
  invalid_request: 400,
  rollout_disabled: 403,
  profile_conflict: 409,
  unavailable: 503,
  principal_unavailable: 503,
} as const;

type ErrorCode = keyof typeof HTTP_ERRORS;
type Answer = { status: number; body: SyncReply | { error: ErrorCode } };

export function fakeSync(overrides: Partial<SyncStatus> = {}, restartOnOptIn = false, workspaceId = WORKSPACE) {
  const status: SyncStatus = {
    state: 'off', optedIn: false, rolloutEnabled: true, paused: false, restartRequired: false, address: null, ...overrides,
  };
  const calls: SyncRequest[] = [];
  let failure: ErrorCode | undefined;
  let approvalShown = false;
  const ok = (fields: Omit<SyncReply, 'status'> = {}): Answer => ({ status: 200, body: { status: { ...status }, ...fields } });
  const refuse = (error: ErrorCode): Answer => ({ status: HTTP_ERRORS[error], body: { error } });
  const complete = () => {
    Object.assign(status, { state: 'catching_up', workspaceId, personId: 'signed-person', userId: 'signed-user' });
    return ok();
  };

  return {
    status,
    calls,
    failNext: (code: ErrorCode) => { failure = code; },
    reply(body: SyncRequest, authorization = `Bearer ${TEST_TOKEN}`): Answer {
      calls.push(body);
      if (authorization !== `Bearer ${TEST_TOKEN}`) return refuse('unauthorized');
      if (failure) {
        const answer = refuse(failure);
        failure = undefined;
        return answer;
      }
      if (body.action === 'status') return ok();
      if (!status.rolloutEnabled) return refuse('rollout_disabled');
      if (body.action === 'opt_in') {
        status.optedIn = true;
        status.restartRequired = restartOnOptIn;
        return ok();
      }
      if (!status.optedIn || status.restartRequired) return refuse('profile_conflict');
      switch (body.action) {
        case 'create':
          if (body.workspaceId !== workspaceId || !body.deviceName) return refuse('profile_conflict');
          complete();
          return ok({ recoveryWords: ARTIFACTS.recoveryWords });
        case 'invite':
          return ok({ invitation: ARTIFACTS.invitation });
        case 'accept':
          if ('invitation' in body && body.invitation === ARTIFACTS.invitation && body.personName && body.deviceName) {
            return ok({ request: ARTIFACTS.request, recoveryWords: ARTIFACTS.recoveryWords });
          }
          if ('request' in body && body.request === ARTIFACTS.request) return ok({ welcome: ARTIFACTS.welcome });
          if ('welcome' in body && body.welcome === ARTIFACTS.welcome) return complete();
          return refuse('profile_conflict');
        case 'pair_offer':
          approvalShown = false;
          return ok({ offer: ARTIFACTS.offer });
        case 'pair_request':
          if (body.offer !== ARTIFACTS.offer || !body.deviceName) return refuse('profile_conflict');
          return ok({ request: ARTIFACTS.pairingRequest });
        case 'pair_challenge':
          return body.request === ARTIFACTS.pairingRequest ? ok({ challenge: ARTIFACTS.challenge }) : refuse('profile_conflict');
        case 'pair_answer':
          return body.challenge === ARTIFACTS.challenge ? ok({ answer: ARTIFACTS.answer, code: ARTIFACTS.code }) : refuse('profile_conflict');
        case 'pair_compare':
          if (body.answer !== ARTIFACTS.answer) return refuse('profile_conflict');
          approvalShown = true;
          return ok({ code: ARTIFACTS.code });
        case 'pair_approve':
          return approvalShown && body.code === ARTIFACTS.code ? ok({ approval: ARTIFACTS.approval }) : refuse('profile_conflict');
        case 'pair_accept':
          return body.approval === ARTIFACTS.approval ? complete() : refuse('profile_conflict');
        case 'recovery_info':
          return ok({ recovery: ARTIFACTS.recovery });
        case 'recover':
          if ('recovery' in body && body.recovery === ARTIFACTS.recovery && body.recoveryWords === ARTIFACTS.recoveryWords && body.deviceName) {
            return ok({ request: ARTIFACTS.recoveryRequest });
          }
          if ('request' in body && body.request === ARTIFACTS.recoveryRequest) return ok({ welcome: ARTIFACTS.welcome });
          if ('welcome' in body && body.welcome === ARTIFACTS.welcome) return complete();
          return refuse('profile_conflict');
        case 'acknowledge_words':
          return ok();
        case 'pause':
          status.paused = body.paused;
          status.state = body.paused ? 'off' : 'up_to_date';
          return ok();
        case 'leave':
          status.state = 'removed';
          status.address = null;
          return ok();
        case 'peer':
          return ok();
        default:
          return refuse('invalid_request');
      }
    },
  };
}

export function fakeSyncFetch(fake: ReturnType<typeof fakeSync>): typeof fetch {
  return async (url, init) => {
    if (url !== '/api/sync' || init?.method !== 'POST' || typeof init.body !== 'string') {
      throw new Error('Expected a local POST to /api/sync');
    }
    const answer = fake.reply(JSON.parse(init.body) as SyncRequest, new Headers(init.headers).get('Authorization') ?? '');
    return Response.json(answer.body, { status: answer.status });
  };
}
