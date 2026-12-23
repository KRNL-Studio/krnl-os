import { Suspense, useState } from 'react';
import { useOptionalQuery } from '@/appPages/useOptionalQuery';
import { Share } from '@/lib/lazyPages';
import { api, type Doc } from '../../shared/api';
import { useLocality } from './locality';

/**
 * Sharing a project, in one place: what the button says, and the window it opens. The window itself shows only what the person may do.
 * A local workspace is one person's, so there it has no button.
 */
export function useShare(project: Doc<'projects'>) {
  const local = useLocality() === 'local';
  const [open, setOpen] = useState(false);
  const found = useOptionalQuery(api.sharing.project, local ? 'skip' : { projectId: project._id });
  const others = found.status === 'ok' && found.value ? found.value.people.filter((p) => !p.you).length : 0;
  return {
    label: others ? `Shared with ${others}` : 'Share',
    share: local ? undefined : () => setOpen(true),
    /** Someone is about to press it: its code comes now. */
    near: Share.prefetch,
    window: open && (
      <Suspense>
        <Share project={project} onClose={() => setOpen(false)} />
      </Suspense>
    ),
  };
}
