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
