// The attachment chips in the overhaul's look (docs/design/kernel-ui-spec.md 2.4, 3.8, 3.12): ink progress, danger
// only for a file that failed, every icon button named, and no browser tooltips.
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UploadTray } from '../src/attachments/AttachUI';
import type { Upload, Uploads } from '../src/attachments/useUploads';

const upload = (over: Partial<Upload>): Upload => ({
  key: over.name ?? 'k',
  name: 'plan.pdf',
  size: 2048,
  contentType: 'application/pdf',
  progress: 0,
  status: 'uploading',
  ...over,
});

const tray = (uploads: Upload[], refused: string[] = []) =>
  renderToStaticMarkup(
    createElement(UploadTray, {
      uploads: { uploads, refused, cancel: () => {}, dismissRefused: () => {} } as unknown as Uploads,
    }),
  );

describe('the upload tray', () => {
  it('shows nothing while the box holds no files', () => {
    expect(tray([])).toBe('');
  });

  it('draws a file going up with its share done as an ink bar, and a way to cancel it', () => {
    const html = tray([upload({ name: 'plan.pdf', progress: 40 })]);
    expect(html).toContain('role="progressbar"');
    expect(html).toContain('aria-valuenow="40"');
    expect(html).toContain('40%');
    expect(html).toContain('aria-label="Cancel upload of plan.pdf"');
    expect(html).toContain('bg-foreground');
    expect(html).not.toMatch(/primary|brand|orange/);
    expect(html).not.toContain('title=');
  });

  it('says a file waits its turn rather than showing 0%', () => {
    expect(tray([upload({ waiting: true })])).toContain('Waiting');
  });

  it('marks a failed file in the danger colour and says why', () => {
    const html = tray([upload({ name: 'big.mov', status: 'failed', error: 'The file is too big' })]);
    expect(html).toContain('data-status="failed"');
    expect(html).toContain('border-danger-fg');
    expect(html).toContain('Not uploaded');
    expect(html).toContain('big.mov: The file is too big');
    expect(html).toContain('aria-label="Remove big.mov"');
    expect(html).not.toContain('role="progressbar"');
  });

  it('shows a file that is up by its size', () => {
    const html = tray([upload({ status: 'ready', progress: 100, size: 2048 })]);
    expect(html).toContain('2 KB');
    expect(html).not.toContain('role="progressbar"');
  });

  it('says why files were refused, with a named way to dismiss it', () => {
    const html = tray([], ['Only 10 files at once.']);
    expect(html).toContain('role="alert"');
    expect(html).toContain('Only 10 files at once.');
    expect(html).toContain('aria-label="Dismiss"');
  });
});
