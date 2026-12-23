import { isLoopbackOrigin } from '@/agents/setupCommand';

/** Whether this KRNL OS is reached at an address on this computer only (the desktop app, at 127.0.0.1). */
export const isLocalOrigin = isLoopbackOrigin;

/** What the invite dialog says an agent invite is for. A workspace on this computer can be reached only
 *  from this computer, so it says so, and names what works, instead of promising hosted bots a way in. */
export function agentInviteIntro(origin: string): string {
  return isLocalOrigin(origin)
    ? 'This workspace runs on this computer only, so a hosted bot (ChatGPT, Grok, claude.ai) cannot reach it. An agent that runs on this computer can join with its own key. For Claude Code or Codex here, Connect a device on the Your AIs page sets it all up.'
    : 'An agent (a hosted bot, an assistant with its own computer) joins with its own key. No account or sign-in.';
}

/** The message to paste to an invited agent: how to trade its one-time code for a key, and connect. */
export function agentInviteMessage({
  origin,
  workspace,
  name,
  code,
}: {
  origin: string;
  workspace: string;
  name: string;
  code: string;
}): string {
  const device = name.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 60) || 'agent';
  const local = isLocalOrigin(origin);
  return [
    `You're invited to the KRNL OS workspace "${workspace}" as the agent "${name}". No sign-in or account is needed.`,
    ...(local
      ? [
          '',
          `This workspace runs on one computer, at ${origin}. Only a program on that computer can reach this`,
          'address. Do these steps from there; from anywhere else they cannot work.',
        ]
      : []),
    '',
    '1. Get your key (one-time code, valid for 15 minutes):',
    `   POST ${origin}/api/pair`,
    '   Content-Type: application/json',
    `   {"code":"${code}","device":"${device}"}`,
    `   If you only have a browser, open ${origin}/agent/join.html#${code} and press "Get my key".`,
    '',
    `2. The reply has your key and how to connect: the MCP server ${origin}/api/mcp with the header`,
    '   "Authorization: Bearer <key>", or the HTTP API. Keep the key secret.',
    '',
    `3. Start with checkin, as "${name}".`,
  ].join('\n');
}
