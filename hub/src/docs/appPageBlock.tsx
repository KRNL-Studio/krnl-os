/* eslint-disable react-refresh/only-export-components -- BlockNote registers the component through the exported spec. */
import { Suspense } from 'react';
import { createReactBlockSpec, type ReactCustomBlockRenderProps } from '@blocknote/react';
import { appPageBlockConfig } from '../../shared/databaseBlock';
import type { DocumentEditor } from './databaseBlock';
import { UiErrorBoundary } from '@/components/intelligent-ui/UiErrorBoundary';
import { ViewSkeleton } from '@/databases/ViewSkeleton';
import { AppPageBlockView, useReady } from '@/lib/lazyPages';
import '@/databases/databases.css';
import '@/databases/record.css';

export type AppPageBlockProps = { pageId: string; blockId: string; widgetId: string; bindings: string };
const empty: AppPageBlockProps = { pageId: '', blockId: '', widgetId: '', bindings: '{}' };

/** Inserts an App Page block after the cursor's block. With no props it is the picker. */
export function insertAppPageBlock(editor: DocumentEditor, props: Partial<AppPageBlockProps> = {}) {
  const cursor = editor.getTextCursorPosition().block;
  editor.insertBlocks([{ type: 'appPage', props: { ...empty, ...props } }], cursor, 'after');
}

function Loading() {
  return (
    <div contentEditable={false} className="db-linked-placeholder">
      <ViewSkeleton />
    </div>
  );
}

function AppPageBlock({ block, editor }: ReactCustomBlockRenderProps<typeof appPageBlockConfig>) {
  if (!useReady(AppPageBlockView, true)) return <Loading />;
  return <AppPageBlockView props={block.props} onPick={(props) => editor.updateBlock(block, { props })} />;
}

export const appPage = createReactBlockSpec(appPageBlockConfig, {
  render: (props) => (
    <UiErrorBoundary resetKey={JSON.stringify(props.block.props)} what="block">
      <Suspense fallback={<Loading />}>
        <AppPageBlock {...props} />
      </Suspense>
    </UiErrorBoundary>
  ),
  // Copied out of the editor, the block says what it was; its page is never read into the copy.
  toExternalHTML: ({ block }) => (
    <div data-atlas-app-page={JSON.stringify(block.props)}>
      <p>{block.props.widgetId ? 'Widget' : 'App'}</p>
    </div>
  ),
})();
