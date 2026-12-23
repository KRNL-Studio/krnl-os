import { useRef } from 'react';
import { useQuery } from 'convex/react';
import { useParams } from 'react-router';
import { api, type Id } from '../../shared/api';
import { PageBar } from '@/components/PageBar';
import { Empty } from '@/components/ui/empty';
import { PageSkeleton } from '@/components/ui/skeleton';
import { useMinute } from '@/lib/useMinute';
import { useSkeletonDelay } from '@/shell/QueryState';
import { useWorkspace } from '@/shell/workspace';
import { FactRead } from './Fact';
import './memory.css';

/** The About me of a teammate who shares it with this workspace. It is theirs to write, and this one only reads it. */
export function AboutOf() {
  const { memberId } = useParams();
  const w = useWorkspace();
  const page = useQuery(api.aboutMe.ofMember, { memberId: memberId as Id<'members'> });
  const title = useRef<HTMLHeadingElement>(null);
  const now = useMinute();
  const late = useSkeletonDelay(page === undefined);
  const about = page && `About ${page.name}`;
  return (
    <div className="memory">
      <PageBar up={{ label: 'About me', to: `/w/${w.workspace._id}/about` }} title={about} under={title} />
      {page === null ? (
        <Empty line="Nobody shares this page with you" />
      ) : (
        <article className="memory-page">
          {page ? (
            <>
              <h1 ref={title}>
                {about}
                <i>.</i>
              </h1>
              <p className="memory-lede">
                {page.name} shares this with {w.workspace.name}, so your AIs can read it too.
              </p>
              <ol aria-label={about!} className="memory-lines">
                {page.lines.map((line, at) => (
                  <FactRead key={at} {...line} now={now} />
                ))}
              </ol>
            </>
          ) : (
            late && <PageSkeleton kind="doc" />
          )}
        </article>
      )}
    </div>
  );
}
