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
  originalExportPath: '/fixture/original-workspace.jsonl.gz',
};

export const ADMISSION_ERRORS = {
  invalid_join_request: 400,
  admission_authority_required: 403,
  invitation_role_forbidden: 403,
  wrong_workspace: 409,
  invitation_wrong_device: 409,
  invitation_expired: 409,
  invitation_revoked: 409,
  invitation_spent: 409,
  join_device_replay: 409,
  admission_scope_unavailable: 409,
} as const;

export const IMPORT_REPAIR_ERRORS = {
  import_provenance_required: 409,
  import_archive_unavailable: 409,
  import_archive_wrong_workspace: 409,
  import_archive_mismatch: 409,
  import_archive_invalid: 409,
  import_row_unverified: 409,
  import_repair_owner_required: 403,
} as const;

export const IMPORT_ATTACHMENT_REFUSAL = {
  message: 'The export is missing the original bytes for this attachment or they do not match the bytes in this profile. Choose the original export with those bytes, or keep using this profile locally.',
  row: { table: '_storage', id: 'legacy-attachment' },
};

export const ENROLLMENT_ERRORS = {
  workspace_already_enrolled: 409,
  profile_left: 409,
} as const;

export const SOURCE_ENROLLMENT_ERRORS = {
  sync_owner_required: 403,
  sync_workspace_missing: 404,
  sync_source_sign_in_required: 409,
  sync_source_changed: 409,
  sync_channel_scope_required: 409,
  sync_baseline_handoff_too_large: 409,
  sync_enrollment_unavailable: 503,
} as const;

export const HTTP_ERRORS = {
  unauthorized: 401,
  invalid_request: 400,
  rollout_disabled: 403,
  profile_conflict: 409,
  invalid_relay_url: 400,
  unavailable: 503,
  ...ADMISSION_ERRORS,
  ...IMPORT_REPAIR_ERRORS,
  ...ENROLLMENT_ERRORS,
  ...SOURCE_ENROLLMENT_ERRORS,
} as const;

type ErrorCode = keyof typeof HTTP_ERRORS;
type RefusalDetail = { row?: { table: string; id: string }; message?: string };
type Answer = { status: number; body: SyncReply | ({ error: ErrorCode } & RefusalDetail) };

export function fakeSync(overrides: Partial<SyncStatus> = {}, restartOnOptIn = false, workspaceId = WORKSPACE) {
  const status: SyncStatus = {
    state: 'off', optedIn: false, rolloutEnabled: true, paused: false, restartRequired: false,
    recoveryWordsPending: false, address: null,
    attachments: { pendingFiles: 0, pendingBytes: 0, blockedReason: null },
    relayUrl: null, relayRestartRequired: false, syncPath: null,
    ...overrides,
  };
  const calls: SyncRequest[] = [];
  const launchRelay = status.relayUrl;
  let failure: { code: ErrorCode; action?: SyncRequest['action']; detail?: RefusalDetail } | undefined;
  let approvalShown = false;
  const ok = (fields: Omit<SyncReply, 'status'> = {}): Answer => ({ status: 200, body: { status: { ...status }, ...fields } });
  const refuse = (error: ErrorCode, detail?: RefusalDetail): Answer => ({
    status: HTTP_ERRORS[error],
    body: {
      error,
      ...(error === 'import_row_unverified' ? { row: { table: 'issues', id: 'legacy-issue' } } : {}),
      ...detail,
    },
  });
  const complete = () => {
    Object.assign(status, { state: 'catching_up', workspaceId, personId: 'signed-person', userId: 'signed-user' });
    return ok();
  };

  return {
    status,
    calls,
    user: { _id: 'provisional-user', name: 'Local person' },
    failNext: (code: ErrorCode, action?: SyncRequest['action'], detail?: RefusalDetail) => {
      failure = { code, action, detail };
    },
    reply(body: SyncRequest, authorization = `Bearer ${TEST_TOKEN}`): Answer {
      calls.push(body);
      if (authorization !== `Bearer ${TEST_TOKEN}`) return refuse('unauthorized');
      if (failure && (!failure.action || failure.action === body.action)) {
        const answer = refuse(failure.code, failure.detail);
        failure = undefined;
        return answer;
      }
      if (body.action === 'status') return ok();
      if (!status.rolloutEnabled) return refuse('rollout_disabled');
      if (body.action === 'set_relay') {
        if (body.relayUrl !== null) {
          const url = URL.parse(body.relayUrl);
          if (!url || url.protocol !== 'https:' || !url.hostname || url.pathname !== '/' ||
              url.username || url.password || url.search || url.hash) return refuse('invalid_relay_url');
        }
        status.relayUrl = body.relayUrl;
        status.relayRestartRequired = status.relayUrl !== launchRelay;
        return ok();
      }
      if (body.action === 'repair_import') {
        if (status.workspaceId) return refuse('profile_conflict');
        if (body.workspaceId !== workspaceId) return refuse('import_archive_wrong_workspace');
        if (body.archivePath !== ARTIFACTS.originalExportPath) return refuse('import_archive_unavailable');
        return ok({ repair: { state: 'verified', workspaceId, verifiedRows: 5, nativeRows: 1, alreadyVerified: false } });
      }
      if (body.action === 'opt_in') {
        status.optedIn = true;
        status.restartRequired = restartOnOptIn;
        return ok();
      }
      if (!status.optedIn || status.restartRequired) return refuse('profile_conflict');
      switch (body.action) {
        case 'create':
          if (status.state === 'removed') return refuse('profile_left');
          if (status.workspaceId && body.workspaceId !== status.workspaceId) return refuse('workspace_already_enrolled');
          if (body.workspaceId !== workspaceId || !body.deviceName) return refuse('profile_conflict');
          if (status.workspaceId) return ok({ recoveryWords: status.recoveryWordsPending ? ARTIFACTS.recoveryWords : null });
          complete();
          status.recoveryWordsPending = true;
          return ok({ recoveryWords: ARTIFACTS.recoveryWords });
        case 'invite':
          return ok({ invitation: ARTIFACTS.invitation });
        case 'accept':
          if ('invitation' in body && body.invitation === ARTIFACTS.invitation && body.personName && body.deviceName) {
            status.recoveryWordsPending = true;
            return ok({ request: ARTIFACTS.request, recoveryWords: ARTIFACTS.recoveryWords });
          }
          if ('request' in body) {
            // The same signed request returns the same welcome on every successful submission.
            return body.request === ARTIFACTS.request ? ok({ welcome: ARTIFACTS.welcome }) : refuse('invalid_join_request');
          }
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
        case 'read_pending_words':
          return ok({ recoveryWords: status.recoveryWordsPending ? ARTIFACTS.recoveryWords : null });
        case 'acknowledge_words':
          status.recoveryWordsPending = false;
          return ok();
        case 'pause':
          status.paused = body.paused;
          status.state = body.paused ? 'off' : 'up_to_date';
          return ok();
        case 'leave':
          status.state = 'removed';
          status.address = null;
          status.recoveryWordsPending = false;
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
