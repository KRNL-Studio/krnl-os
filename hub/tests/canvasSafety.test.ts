import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { describe, expect, test } from 'vitest';

/* The board canvas renders stored content (written by editors and agents) into
   markup, styles and links that every viewer's session runs. public/canvas/safety.js
   holds the checks; this runs that same file, unchanged, outside the browser. */
const here = dirname(fileURLToPath(import.meta.url));
const source = readFileSync(resolve(here, '../public/canvas/safety.js'), 'utf8');
const sandbox: { URL: typeof URL; Safe?: unknown } = { URL };
runInNewContext(source, sandbox, { filename: 'safety.js' });
const { Safe } = sandbox as {
  Safe: {
    text: (v: unknown) => string;
    attr: (v: unknown) => string;
    token: (v: unknown, fallback?: string) => string;
    number: (v: unknown, lo: number, hi: number, fallback: number) => number;
    align: (v: unknown, fallback?: string) => string;
    url: (v: unknown) => string;
    image: (v: unknown) => string;
  };
};

/** The payload from BOARD-1: a tone with a closing quote, then an event handler. */
const HOSTILE_TONE = 'ink" onmouseover="alert(document.cookie)" x="';
const PAYLOAD = '<img src=x onerror="alert(1)">';

describe('stored board content in markup (BOARD-1)', () => {
  test('a tone that breaks out of the class attribute is refused, not written', () => {
    expect(Safe.token(HOSTILE_TONE, 'ink')).toBe('ink');
    // Built the way componentHTML builds it, the value cannot add an attribute.
    const cls = ['cmp', Safe.token('text'), 'tone-' + Safe.token(HOSTILE_TONE, 'ink')].join(' ');
    const markup = `<div class="${cls}" data-k="k1"></div>`;
    expect(markup).not.toContain('onmouseover');
    expect(markup).toBe('<div class="cmp text tone-ink" data-k="k1"></div>');
  });

  test('a component kind must be a bare word', () => {
    expect(Safe.token('title')).toBe('title');
    expect(Safe.token('title" onclick="x')).toBe('');
    expect(Safe.token('title" onclick="x', 'unknown')).toBe('unknown');
    expect(Safe.token(undefined, 'unknown')).toBe('unknown');
  });

  test('text and attribute values are escaped, quotes included', () => {
    expect(Safe.text(PAYLOAD)).toBe('&lt;img src=x onerror=&quot;alert(1)&quot;&gt;');
    expect(Safe.attr(`a" onmouseover="alert(1)`)).not.toMatch(/"/);
    expect(Safe.attr("it's & <b>")).toBe('it&#39;s &amp; &lt;b&gt;');
    expect(Safe.text(null)).toBe('');
  });

  test('numeric style values are clamped, and anything else falls back', () => {
    expect(Safe.number('12;background:url(x)', 4, 300, 15)).toBe(15);
    expect(Safe.number(Number.NaN, 4, 300, 15)).toBe(15);
    expect(Safe.number(9999, 4, 300, 15)).toBe(300);
    expect(Safe.number(-5, 100, 900, 400)).toBe(100);
    expect(Safe.number(26, 4, 300, 15)).toBe(26);
  });

  test('text alignment is one of four words', () => {
    expect(Safe.align('center')).toBe('center');
    expect(Safe.align('left;position:fixed')).toBe('left');
    expect(Safe.align('weird', 'right')).toBe('right');
  });
});

describe('stored links and pictures', () => {
  test('a javascript: link never becomes an address', () => {
    expect(Safe.url('javascript:alert(document.domain)')).toBe('');
    expect(Safe.url('JavaScript:alert(1)')).toBe('');
    expect(Safe.url('java\tscript:alert(1)')).toBe('');
    expect(Safe.url(' javascript:alert(1)')).toBe('');
    expect(Safe.url('data:text/html,<script>alert(1)</script>')).toBe('');
    expect(Safe.url('/relative/path')).toBe('');
  });

  test('web and mail addresses pass through, normalised', () => {
    expect(Safe.url('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(Safe.url('http://example.com')).toBe('http://example.com/');
    expect(Safe.url('mailto:someone@example.com')).toBe('mailto:someone@example.com');
    expect(Safe.url(42)).toBe('');
  });

  test('pictures are remote web addresses or inline raster images only', () => {
    expect(Safe.image('https://cdn.example.com/x.png')).toBe('https://cdn.example.com/x.png');
    expect(Safe.image('data:image/png;base64,iVBORw0KGgo=')).toBe('data:image/png;base64,iVBORw0KGgo=');
    expect(Safe.image('data:image/svg+xml;base64,PHN2Zz4=')).toBe('');
    expect(Safe.image('data:text/html;base64,PHNjcmlwdD4=')).toBe('');
    expect(Safe.image('javascript:alert(1)')).toBe('');
  });
});

describe('where the board may load a script from', () => {
  const policy = readFileSync(resolve(here, '../public/canvas/policy.js'), 'utf8');
  const page = readFileSync(resolve(here, '../public/canvas/index.html'), 'utf8');
  const run = (href: string) => {
    const added: { httpEquiv: string; content: string }[] = [];
    const meta = { httpEquiv: '', content: '' };
    const document = { createElement: () => meta, head: { appendChild: (m: typeof meta) => added.push(m) } };
    runInNewContext(policy, { document, location: new URL(href) }, { filename: 'policy.js' });
    return added;
  };

  test('only from the canvas folder on its own origin, before any other script runs', () => {
    expect(run('https://os.krnl.studio/canvas/index.html')).toEqual([
      { httpEquiv: 'Content-Security-Policy', content: "script-src https://os.krnl.studio/canvas/; object-src 'none'; base-uri 'none'" },
    ]);
    // The desktop's core on a port of its own.
    expect(run('http://127.0.0.1:43117/canvas/index.html')[0].content).toMatch(/^script-src http:\/\/127\.0\.0\.1:43117\/canvas\/;/);
    // Opened some other way, the page keeps the site's policy alone rather than blocking every script.
    expect(run('file:///tmp/canvas/index.html')).toEqual([]);
    const scripts = [...page.matchAll(/<script src="([^"]+)"/g)].map((m) => m[1]);
    expect(scripts[0]).toBe('policy.js');
  });
});
