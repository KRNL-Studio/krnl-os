import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { NoDateProperty } from '../src/databases/NoDateProperty';
import { emptyStateReplacesView } from '../src/databases/presentation';

const text = (html: string) =>
  html
    .replace(/<[^>]+>/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

describe('empty dated views', () => {
  it('keeps a calendar or timeline on screen when only this period is empty', () => {
    // A calendar with three rows and none dated this month said "No rows to show" and hid the calendar.
    expect(emptyStateReplacesView('calendar', false)).toBe(false);
    expect(emptyStateReplacesView('timeline', false)).toBe(false);
    // An empty database still offers a new row or an import, whatever the view.
    expect(emptyStateReplacesView('calendar', true)).toBe(true);
    expect(emptyStateReplacesView('table', false)).toBe(true);
    expect(emptyStateReplacesView('board', false)).toBe(true);
  });

  it('says a calendar needs a date property and offers to add one', () => {
    const html = renderToStaticMarkup(createElement(NoDateProperty, { view: 'calendar', onAdd: () => {} }));
    expect(text(html)).toContain('This calendar needs a date property');
    expect(text(html)).toContain('Add a date property');
    expect(html).toContain('<button');
    expect(text(html)).not.toContain('No rows to show');
  });

  it('offers nothing to press to someone who cannot add a property', () => {
    const html = renderToStaticMarkup(createElement(NoDateProperty, { view: 'timeline' }));
    expect(text(html)).toContain('This timeline needs a date property');
    expect(html).not.toContain('<button');
  });
});
