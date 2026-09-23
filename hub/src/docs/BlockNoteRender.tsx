import type { ComponentProps } from 'react';
import { BlockNoteView } from '@blocknote/shadcn';
import { useTheme } from '@/lib/theme';

export function BlockNoteRender({ editor, editable }: { editor: unknown; editable: boolean }) {
  const { resolvedTheme } = useTheme();
  return <BlockNoteView editor={editor as ComponentProps<typeof BlockNoteView>['editor']} editable={editable} theme={resolvedTheme === 'dark' ? 'dark' : 'light'} />;
}
