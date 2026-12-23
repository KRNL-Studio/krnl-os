// What an agent invite tells the agent. A workspace on this computer (the desktop app, at 127.0.0.1)
// cannot be reached by a hosted bot, so its invite says so instead of handing out an address it cannot use.
import { expect, test } from 'vitest';
import { agentInviteIntro, agentInviteMessage } from '../src/shell/agentInvite';

const invite = { workspace: 'Studio', name: 'Grok', code: 'AB12-CD34' };

test('a hosted workspace sends the agent to its public address', () => {
  const text = agentInviteMessage({ origin: 'https://os.krnl.studio', ...invite });
  expect(text).toContain('POST https://os.krnl.studio/api/pair');
  expect(text).toContain('{"code":"AB12-CD34","device":"grok"}');
  expect(text).not.toContain('one computer');
  expect(agentInviteIntro('https://os.krnl.studio')).toContain('a hosted bot');
});

test('a workspace on this computer says only a program there can reach it, and offers what works', () => {
  const origin = 'http://127.0.0.1:47105';
  const text = agentInviteMessage({ origin, ...invite });
  expect(text).toContain(`This workspace runs on one computer, at ${origin}. Only a program on that computer can reach this`);
  // The address is right for an agent on this computer.
  expect(text).toContain(`POST ${origin}/api/pair`);
  expect(text).toContain(`${origin}/api/mcp`);
  const intro = agentInviteIntro(origin);
  expect(intro).toContain('cannot reach it');
  expect(intro).toContain('Connect a device on the Your AIs page');
  expect(intro).not.toMatch(/^An agent \(a hosted bot/);
});
