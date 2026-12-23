import { getFormattingToolbarItems } from '@blocknote/react';
import { isValidElement, type ReactElement } from 'react';
import { FileOpenButton } from './FileOpenButton';
import { FileReplaceButton } from './FileReplaceButton';

const DOWNLOAD_KEY = 'fileDownloadButton';
const REPLACE_KEY = 'replaceFileButton';

/** BlockNote's formatting toolbar items, with its file download button replaced by `FileOpenButton`, which
 *  opens the file through `openFile` (src/lib/openFile.ts), and its replace button by `FileReplaceButton`, which
 *  opens the app's own file panel. Everything else is BlockNote's own. */
export function documentToolbarItems(): ReactElement[] {
  return getFormattingToolbarItems().map((item) => {
    if (!isValidElement(item)) return item;
    if (item.key === DOWNLOAD_KEY) return <FileOpenButton key={DOWNLOAD_KEY} />;
    if (item.key === REPLACE_KEY) return <FileReplaceButton key={REPLACE_KEY} />;
    return item;
  });
}
