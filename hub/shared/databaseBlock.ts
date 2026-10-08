import { BlockNoteSchema, createBlockSpec, defaultBlockSpecs } from '@blocknote/core';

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
export const serverDocumentSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    databaseView: createBlockSpec(databaseBlockConfig, {
      render: () => {
        throw new Error('The server document schema is headless');
      },
    })(),
  },
});
