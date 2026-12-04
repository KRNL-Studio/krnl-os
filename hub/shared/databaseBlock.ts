import { BlockNoteSchema, createBlockSpec, createInlineContentSpec, defaultBlockSpecs, defaultInlineContentSpecs } from '@blocknote/core';

export const databaseBlockConfig = {
  type: 'databaseView',
  content: 'none',
  propSchema: {
    databaseId: { default: '' },
    viewId: { default: '' },
    config: { default: '{}' },
    databaseName: { default: '' },
    viewName: { default: '' },
    url: { default: '' },
  },
} as const;
/**
 * An App Page (a Knowledge Intelligent UI page) shown inside a doc, live. `pageId` names the page; `blockId`, when
 * set, shows only that block of it, which the page must allow (`embeddable`). A stored widget is shown with
 * `widgetId` instead, fed by `bindings` (JSON, keyed by the widget's reads). Nothing about the page is stored here,
 * not even its title: each reader sees it only as far as they can read the page and its data.
 */
export const appPageBlockConfig = {
  type: 'appPage',
  content: 'none',
  propSchema: {
    pageId: { default: '' },
    blockId: { default: '' },
    widgetId: { default: '' },
    bindings: { default: '{}' },
  },
} as const;
/** A person or agent named in a page with @ (KOB-60). The member's id is what counts: the page shows their
 *  current name, and `name` is what they were called when picked, for wherever that cannot be read. */
export const mentionConfig = {
  type: 'mention',
  propSchema: {
    memberId: { default: '' },
    name: { default: '' },
  },
  content: 'none',
} as const;
export const serverDocumentSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    databaseView: createBlockSpec(databaseBlockConfig, {
      render: () => {
        throw new Error('The server document schema is headless');
      },
    })(),
    appPage: createBlockSpec(appPageBlockConfig, {
      render: () => {
        throw new Error('The server document schema is headless');
      },
    })(),
  },
  inlineContentSpecs: {
    ...defaultInlineContentSpecs,
    mention: createInlineContentSpec(mentionConfig, {
      render: () => {
        throw new Error('The server document schema is headless');
      },
    }),
  },
});
