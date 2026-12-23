import { inflateSync } from 'node:zlib';
import { describe, expect, it } from 'vitest';
import { exportFileName, exportScale, pdfPage, scopeSelector } from '../src/boards/boardExport';
import { imagePdf } from '../src/boards/pdf';

/* Download as PNG or PDF on a board (KOB-108). The drawing itself is checked in a browser by the verify journey
   board-export.mjs; these check the parts a browser cannot show going wrong: the PDF's own structure, how big a
   picture of a big board may be, and the file's name. */

const pdfText = async (blob: Blob) => Buffer.from(await blob.arrayBuffer());

describe('a PDF of one picture', () => {
  const rgb = new Uint8Array([255, 0, 0, 0, 255, 0, 0, 0, 255, 10, 20, 30, 40, 50, 60, 70, 80, 90]);

  it('is a PDF any reader can find its way round: every object where the cross-reference table says', async () => {
    const bytes = await pdfText(
      await imagePdf({ rgb, pixelsWide: 3, pixelsHigh: 2, width: 225, height: 150, title: 'Launch map' }),
    );
    const text = bytes.toString('latin1');
    expect(text.startsWith('%PDF-1.4\n')).toBe(true);
    expect(text.trimEnd().endsWith('%%EOF')).toBe(true);
    const start = Number(text.match(/startxref\n(\d+)\n%%EOF/)![1]);
    expect(text.slice(start, start + 4)).toBe('xref');
    const entries = [...text.slice(start).matchAll(/^(\d{10}) 00000 n $/gm)].map((m) => Number(m[1]));
    expect(entries).toHaveLength(6);
    entries.forEach((at, i) => expect(text.slice(at, at + `${i + 1} 0 obj`.length)).toBe(`${i + 1} 0 obj`));
    // Each line of the table is exactly 20 bytes, as the format requires.
    expect(
      text
        .slice(start)
        .split('\n')
        .slice(2, 9)
        .every((l) => l.length === 19),
    ).toBe(true);
    expect(text).toContain('/MediaBox [0 0 225 150]');
    expect(text).toContain('q 225 0 0 150 0 0 cm /Im0 Do Q');
  });

  it('carries the picture pixel for pixel', async () => {
    const bytes = await pdfText(
      await imagePdf({ rgb, pixelsWide: 3, pixelsHigh: 2, width: 225, height: 150, title: 'x' }),
    );
    const text = bytes.toString('latin1');
    const head = text.match(
      /\/Width 3 \/Height 2 \/ColorSpace \/DeviceRGB \/BitsPerComponent 8 \/Filter \/FlateDecode \/Length (\d+) >>\nstream\n/,
    )!;
    const from = head.index! + head[0].length;
    expect([...inflateSync(bytes.subarray(from, from + Number(head[1])))]).toEqual([...rgb]);
  });

  it('is titled with the board name in any alphabet', async () => {
    const title = 'Café plan ✓ योजना';
    const text = (
      await pdfText(await imagePdf({ rgb, pixelsWide: 3, pixelsHigh: 2, width: 1, height: 1, title }))
    ).toString('latin1');
    const hex = text.match(/\/Title <FEFF([0-9A-F]+)>/)![1];
    expect(Buffer.from(hex, 'hex').swap16().toString('utf16le')).toBe(title);
  });

  it('refuses pixels that are not the size it was told', async () => {
    await expect(imagePdf({ rgb, pixelsWide: 4, pixelsHigh: 2, width: 1, height: 1, title: 'x' })).rejects.toThrow();
  });
});

describe('how big a picture of a board is', () => {
  it('is twice the board, for sharp text, when that fits', () => {
    expect(exportScale(1200, 800)).toBe(2);
  });

  it('stays inside what a phone will draw, however big the board', () => {
    for (const [w, h] of [
      [26_000, 10_000],
      [100_000, 500],
      [500, 60_000],
      [9_000, 9_000],
    ]) {
      const s = exportScale(w, h);
      expect(w * s * h * s).toBeLessThanOrEqual(16_000_000 + 1);
      expect(Math.max(w, h) * s).toBeLessThanOrEqual(16_000 + 1e-6);
    }
  });

  it('gives a PDF page three quarters of a point a pixel, up to the biggest page a reader shows', () => {
    expect(pdfPage(1000, 500)).toEqual({ width: 750, height: 375 });
    const big = pdfPage(30_000, 1_000);
    expect(big.width).toBeCloseTo(14_400);
    expect(big.height).toBeCloseTo(480);
  });
});

describe("a download's name", () => {
  it('is the board name, without what a computer refuses in a file name', () => {
    expect(exportFileName('Q4 / plan: "draft"', 'png')).toBe('Q4 plan draft.png');
    expect(exportFileName('a\u0007b\tc', 'pdf')).toBe('a b c.pdf');
    expect(exportFileName('  ', 'pdf')).toBe('Canvas.pdf');
    expect(exportFileName('x'.repeat(300), 'png')).toBe(`${'x'.repeat(120)}.png`);
  });
});

describe("the canvas's styles inside a picture", () => {
  it('moves rules for html, body and :root to the elements standing in for them, and leaves the rest alone', () => {
    expect(scopeSelector('html, body')).toBe('.x-html, .x-body');
    expect(scopeSelector(':root')).toBe('.x-html');
    expect(scopeSelector('body.exporting .rz, body.exporting .dot')).toBe(
      '.x-body.exporting .rz, .x-body.exporting .dot',
    );
    expect(scopeSelector('body:has(.selection-bar) #status')).toBe('.x-body:has(.selection-bar) #status');
    expect(scopeSelector(':is(html.dark) .card')).toBe(':is(.x-html.dark) .card');
    for (const kept of ['.tbody td', '#body', '.cmp.html', 'body-copy', '[data-body] .x'])
      expect(scopeSelector(kept)).toBe(kept);
  });
});
