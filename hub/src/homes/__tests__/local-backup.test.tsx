// @vitest-environment happy-dom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { afterEach, expect, test, vi } from 'vitest';
import { SettingsLocalBackup } from '@/pages/SettingsLocalBackup';
import { stamp } from '@/lib/dates';

afterEach(() => vi.unstubAllGlobals());

test('only the native bridge can check and take a local backup', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<SettingsLocalBackup />));
  expect(host.textContent).toBe('');
  act(() => root.unmount());

  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ latest: 123, verified: null, count: 1, bytes: 1024, failure: null })
    .mockRejectedValueOnce(new Error())
    .mockResolvedValueOnce({ latest: 456, verified: 456, count: 7, bytes: 5 * 1024 ** 2, failure: null });
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  const desktop = createRoot(host);
  await act(async () => desktop.render(<SettingsLocalBackup />));
  expect(invoke).toHaveBeenCalledWith('local_backup', { take: false });
  expect(host.textContent).toContain(`Last backup ${stamp(123)} · Failed its check · 1 copy (1 KB)`);
  expect(host.textContent).toContain('.krnl');
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('[role=alert]')).toBeTruthy();
  await act(async () => host.querySelector('button')!.click());
  expect(invoke).toHaveBeenLastCalledWith('local_backup', { take: true });
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.textContent).toContain(`Last backup ${stamp(456)} · Verified · 7 copies (5.0 MB)`);
  act(() => desktop.unmount());
});

test('a full disk explains the failed daily or manual copy and keeps the cost visible', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  const host = document.createElement('div');
  const root = createRoot(host);
  const last = { latest: 123, verified: 123, count: 2, bytes: 10 * 1024 ** 3 };
  const invoke = vi
    .fn()
    .mockResolvedValueOnce({ ...last, failure: 'space' })
    .mockRejectedValueOnce('other')
    .mockRejectedValueOnce('space')
    .mockResolvedValueOnce({ ...last, latest: 456, verified: 456, failure: null });
  vi.stubGlobal('__KRNL_LOCAL__', {});
  vi.stubGlobal('__TAURI_INTERNALS__', { invoke });
  await act(async () => root.render(<SettingsLocalBackup />));
  const retry = () => act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Not enough disk space');
  await retry();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('folder permissions');
  await retry();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('Not enough disk space');
  expect(host.textContent).toContain('2 copies (10.0 GB)');
  await retry();
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(host.textContent).toContain(stamp(456));
  act(() => root.unmount());
});
