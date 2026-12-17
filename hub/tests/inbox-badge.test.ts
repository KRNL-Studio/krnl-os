// The sidebar's Inbox count is orange only while a question waits on the viewer (spec 2.4). Unread FYI items alone
// give a grey count.
import { createElement as h } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { expect, test } from 'vitest';
import { SidebarMenuBadge } from '../src/components/ui/sidebar';
import { inboxBadge } from '../src/shell/inboxBadge';

test('unread FYI items alone give a grey count', () => {
  expect(inboxBadge(3, 0)).toEqual({ count: 3, waiting: false, label: '3 unread' });
});

test('a waiting question turns the count orange', () => {
  expect(inboxBadge(3, 1)).toEqual({ count: 4, waiting: true, label: '3 unread, 1 waiting on you' });
});

test('a question that is read but not answered still shows, as the waiting count', () => {
  expect(inboxBadge(0, 2)).toEqual({ count: 2, waiting: true, label: '2 waiting on you' });
});

test('nothing unread and nothing waiting shows no count', () => {
  expect(inboxBadge(0, 0)).toEqual({ waiting: false });
});

test('while loading, or on a backend without the waiting count, the count stays grey', () => {
  expect(inboxBadge(4, undefined)).toEqual({ count: 4, waiting: false, label: '4 unread' });
  expect(inboxBadge(0, undefined)).toEqual({ waiting: false });
});

test('the waiting badge is marked for the orange fill', () => {
  expect(renderToStaticMarkup(h(SidebarMenuBadge, { waiting: true }, '3'))).toContain('data-waiting=""');
  expect(renderToStaticMarkup(h(SidebarMenuBadge, null, '3'))).not.toContain('data-waiting=""');
});

test('an unread mention and a separate read question both count', () => {
  expect(inboxBadge(1, 1)).toEqual({ count: 2, waiting: true, label: '1 unread, 1 waiting on you' });
});
