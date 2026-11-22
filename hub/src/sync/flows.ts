import { syncArtifact, type SyncReply, type SyncRequest } from './controls';

export type Field = 'deviceName' | 'personName' | 'invitation' | 'request' | 'welcome' | 'offer' | 'challenge' | 'answer' | 'approval' | 'recovery' | 'recoveryWords';
type Values = Record<Field, string>;

export const FIELD_LABELS: Record<Field, string> = {
  deviceName: 'Device name',
  personName: 'Your name',
  invitation: 'Invitation',
  request: 'Join request',
  welcome: 'Welcome message',
  offer: 'Pairing offer',
  challenge: 'Pairing challenge',
  answer: 'Pairing answer',
  approval: 'Pairing approval',
  recovery: 'Workspace recovery information',
  recoveryWords: 'Your recovery words',
};

type Output = { label: string; text: string };
export type Step = {
  name: StepName;
  output?: Output;
  words?: string;
  code?: string;
  signedRequest?: string;
  deviceName?: string;
  importVerified?: boolean;
};
export type StepName =
  | 'create' | 'repairImport' | 'saveWords'
  | 'invite' | 'inviteRequest' | 'inviteWelcome' | 'sendWelcome' | 'join' | 'joinWelcome'
  | 'pairOffer' | 'pairChallenge' | 'pairCompare' | 'pairApprove' | 'pairSendApproval'
  | 'pairStart' | 'pairAnswer' | 'pairAccept'
  | 'recoveryInfo' | 'recoveryRequest' | 'recover' | 'recoverWelcome';

type Form = {
  fields: readonly Field[];
  submit: string;
  request: (values: Values, workspaceId: string, code: string) => SyncRequest;
  advance?: (reply: SyncReply) => Step | null;
};

type Guide = {
  title: string;
  instruction: string;
  form?: Form;
  alternative?: { label: string; step: StepName };
};

function output(name: StepName, label: string, text: string): Step {
  return { name, output: { label, text } };
}

export const STEPS: Record<StepName, Guide> = {
  create: {
    title: 'Turn on device sync',
    instruction: 'Name this device so you can tell it apart from your other devices.',
    form: {
      fields: ['deviceName'],
      submit: 'Turn on sync',
      request: ({ deviceName }, workspaceId) => ({ action: 'create', workspaceId, deviceName }),
      advance: (r) => r.recoveryWords === null ? null : { name: 'saveWords', words: syncArtifact(r, 'recoveryWords') },
    },
  },
  repairImport: {
    title: 'Verify the original workspace export',
    instruction: 'Choose the export file you used to import this workspace. KRNL OS verifies it on this device before turning on sync.',
  },
  saveWords: {
    title: 'Save your recovery words',
    instruction: 'Keep these words somewhere private and safe. Anyone with them can recover your access. KRNL OS clears its copy when you confirm you have saved them.',
  },
  invite: {
    title: 'Invite a person',
    instruction: 'Use the device that manages invitations for this workspace, usually the device where sync was turned on. Make a single-use invitation here and send it privately.',
    form: {
      fields: [],
      submit: 'Make invitation',
      request: () => ({ action: 'invite' }),
      advance: (r) => output('inviteRequest', 'Invitation', syncArtifact(r, 'invitation')),
    },
    alternative: { label: 'I have their join request', step: 'inviteRequest' },
  },
  inviteRequest: {
    title: 'Send the invitation',
    instruction: 'Ask the other person to open Settings from the KRNL OS menu and choose Join with an invitation. Paste the join request here, on the same device that made the invitation.',
    form: {
      fields: ['request'],
      submit: 'Make welcome message',
      request: ({ request }) => ({ action: 'accept', request }),
      advance: (r) => output('inviteWelcome', 'Welcome message', syncArtifact(r, 'welcome')),
    },
  },
  inviteWelcome: {
    title: 'Send the welcome message',
    instruction: 'Send this message privately. Ask the person to paste it into Settings on their device. Keep their original join request until they’ve joined.',
  },
  sendWelcome: {
    title: 'Send the welcome message',
    instruction: 'Give this message privately to the other person. They paste it into Settings on their device to start syncing.',
  },
  join: {
    title: 'Join with an invitation',
    instruction: 'Paste the invitation from someone who already syncs this workspace.',
    form: {
      fields: ['invitation', 'personName', 'deviceName'],
      submit: 'Make join request',
      request: ({ invitation, personName, deviceName }) => ({ action: 'accept', invitation, personName, deviceName }),
      advance: (r) => ({
        ...output('joinWelcome', 'Join request', syncArtifact(r, 'request')),
        words: syncArtifact(r, 'recoveryWords'),
      }),
    },
  },
  joinWelcome: {
    title: 'Join the workspace',
    instruction: 'Give your join request to the person who invited you. Paste the welcome message they send back here.',
    form: {
      fields: ['welcome'],
      submit: 'Join workspace',
      request: ({ welcome }) => ({ action: 'accept', welcome }),
    },
  },
  pairOffer: {
    title: 'Add another device',
    instruction: 'Keep Settings open on both devices until they are paired. On your new device, choose Pair this device.',
    form: {
      fields: [],
      submit: 'Make pairing offer',
      request: () => ({ action: 'pair_offer' }),
      advance: (r) => output('pairChallenge', 'Pairing offer', syncArtifact(r, 'offer')),
    },
  },
  pairChallenge: {
    title: 'Send the pairing offer',
    instruction: 'Paste this offer on your new device. Paste the pairing request it gives you back here.',
    form: {
      fields: ['request'],
      submit: 'Make pairing challenge',
      request: ({ request }) => ({ action: 'pair_challenge', request }),
      advance: (r) => output('pairCompare', 'Pairing challenge', syncArtifact(r, 'challenge')),
    },
  },
  pairCompare: {
    title: 'Send the pairing challenge',
    instruction: 'Paste this challenge on your new device. Paste the pairing answer it gives you back here.',
    form: {
      fields: ['answer'],
      submit: 'Show comparison code',
      request: ({ answer }) => ({ action: 'pair_compare', answer }),
      advance: (r) => ({ name: 'pairApprove', code: syncArtifact(r, 'code') }),
    },
  },
  pairApprove: {
    title: 'Compare the codes',
    instruction: 'Look at the comparison code on your new device. Approve only if the two codes match. If they differ, start again with a new offer.',
    form: {
      fields: [],
      submit: 'Approve device',
      request: (_values, _workspace, code) => ({ action: 'pair_approve', code }),
      advance: (r) => output('pairSendApproval', 'Pairing approval', syncArtifact(r, 'approval')),
    },
  },
  pairSendApproval: {
    title: 'Send the pairing approval',
    instruction: 'Paste this approval on your new device to finish pairing.',
  },
  pairStart: {
    title: 'Pair this device',
    instruction: 'On your existing device, choose Add another device in Settings. Keep Settings open on both devices and paste its pairing offer here.',
    form: {
      fields: ['offer', 'deviceName'],
      submit: 'Make pairing request',
      request: ({ offer, deviceName }) => ({ action: 'pair_request', offer, deviceName }),
      advance: (r) => output('pairAnswer', 'Pairing request', syncArtifact(r, 'request')),
    },
  },
  pairAnswer: {
    title: 'Send the pairing request',
    instruction: 'Paste this request on your existing device. Paste the pairing challenge it gives you back here.',
    form: {
      fields: ['challenge'],
      submit: 'Make pairing answer',
      request: ({ challenge }) => ({ action: 'pair_answer', challenge }),
      advance: (r) => ({
        ...output('pairAccept', 'Pairing answer', syncArtifact(r, 'answer')),
        code: syncArtifact(r, 'code'),
      }),
    },
  },
  pairAccept: {
    title: 'Compare the codes',
    instruction: 'Paste this answer on your existing device to see its code. If the two codes match, approve there and paste the approval here. If they differ, start again with a new offer.',
    form: {
      fields: ['approval'],
      submit: 'Finish pairing',
      request: ({ approval }) => ({ action: 'pair_accept', approval }),
    },
  },
  recoveryInfo: {
    title: 'Help recover a device',
    instruction: 'Send the workspace recovery information from this device to the person who is recovering. They enter their recovery words on their own device.',
    form: {
      fields: [],
      submit: 'Get recovery information',
      request: () => ({ action: 'recovery_info' }),
      advance: (r) => output('recoveryRequest', 'Workspace recovery information', syncArtifact(r, 'recovery')),
    },
    alternative: { label: 'I have their recovery request', step: 'recoveryRequest' },
  },
  recoveryRequest: {
    title: 'Send the recovery information',
    instruction: 'On the new device, choose Recover with your words in Settings. Paste the recovery request from that device here.',
    form: {
      fields: ['request'],
      submit: 'Make welcome message',
      request: ({ request }) => ({ action: 'recover', request }),
      advance: (r) => output('sendWelcome', 'Welcome message', syncArtifact(r, 'welcome')),
    },
  },
  recover: {
    title: 'Recover with your words',
    instruction: 'Ask someone who already syncs this workspace for its recovery information. Enter your recovery words here on your new device. Keep them private.',
    form: {
      fields: ['recovery', 'recoveryWords', 'deviceName'],
      submit: 'Make recovery request',
      request: ({ recovery, recoveryWords, deviceName }) => ({ action: 'recover', recovery, recoveryWords, deviceName }),
      advance: (r) => output('recoverWelcome', 'Recovery request', syncArtifact(r, 'request')),
    },
  },
  recoverWelcome: {
    title: 'Recover this device',
    instruction: 'Give the recovery request to the person who sent you the workspace recovery information. Paste the welcome message they send back here.',
    form: {
      fields: ['welcome'],
      submit: 'Finish recovery',
      request: ({ welcome }) => ({ action: 'recover', welcome }),
    },
  },
};
