// The Content-Security-Policy the Dev mode page tells an app to add for dev mode.
import { expect, test } from 'vitest';
import { policy, policyText } from '../src/devmode/install';

test('the policy is the three things dev mode loads, and what its own page needs', () => {
  const os = 'https://os.krnl.studio';
  expect(policyText(os).split('\n')).toEqual([
    'script-src https://os.krnl.studio',
    'frame-src https://os.krnl.studio',
    "connect-src 'self'",
    "style-src 'unsafe-inline'",
    'img-src data:',
  ]);
  for (const p of policy(os)) expect(p.why).not.toBe('');
});
