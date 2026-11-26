import { getFormattingToolbarItems } from '@blocknote/react';
import { isValidElement, type ReactElement } from 'react';
import { FileOpenButton } from './FileOpenButton';

const DOWNLOAD_KEY = 'fileDownloadButton';

/** BlockNote's formatting toolbar items, with its file download button replaced by `FileOpenButton`, which
 *  opens the file through `openFile` (src/lib/openFile.ts). Everything else is BlockNote's own. */
export function documentToolbarItems(): ReactElement[] {
  return getFormattingToolbarItems().map((item) =>
    isValidElement(item) && item.key === DOWNLOAD_KEY ? <FileOpenButton key={DOWNLOAD_KEY} /> : item,
  );
}
