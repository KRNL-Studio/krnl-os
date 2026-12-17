// @vitest-environment happy-dom
// The desktop app tells the page what it could not do for the person, such as a link held back because too many are
// opening (krnl-desktop notice.rs, which sends exactly this event), and the page shows it as a toast.
import { afterEach, expect, test, vi } from 'vitest';

const { toastError } = vi.hoisted(() => ({ toastError: vi.fn() }));
vi.mock('sonner', () => ({ toast: { error: toastError } }));

const { APP_NOTICE, listenForAppNotices } = await import('../src/shell/appNotices');

afterEach(() => toastError.mockReset());

const send = (detail: unknown) => window.dispatchEvent(new CustomEvent(APP_NOTICE, { detail }));

test("the app's words show as an error toast while the page listens", () => {
  const stop = listenForAppNotices();
  send({ kind: 'error', text: 'Too many links are opening. Try again in a moment.' });
  expect(toastError).toHaveBeenCalledExactlyOnceWith('Too many links are opening. Try again in a moment.');
  stop();
  send({ kind: 'error', text: 'Again' });
  expect(toastError).toHaveBeenCalledTimes(1);
});

test('anything that is not a notice is ignored', () => {
  const stop = listenForAppNotices();
  for (const detail of [null, 'text', { kind: 'error' }, { kind: 'error', text: '  ' }, { kind: 'other', text: 'x' }]) {
    send(detail);
  }
  window.dispatchEvent(new Event(APP_NOTICE));
  expect(toastError).not.toHaveBeenCalled();
  stop();
});

test('the event is the one the app sends', async () => {
  const { readFileSync } = await import('node:fs');
  const { join } = await import('node:path');
  // Tests run in hub/.
  const native = readFileSync(join(process.cwd(), '../krnl/crates/krnl-desktop/src/notice.rs'), 'utf8');
  expect(native).toContain(`pub const EVENT: &str = "${APP_NOTICE}";`);
});
