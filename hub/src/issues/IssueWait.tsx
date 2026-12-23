import { Skeleton } from '@/components/ui/skeleton';

/** The list before its issues are here: its rows, at their real height. */
export function Waiting() {
  return (
    <div className="issue-wait" role="status" aria-label="Loading issues">
      {Array.from({ length: 12 }, (_, i) => (
        <div key={i}>
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      ))}
    </div>
  );
}

/** An issue before anything is known of it, from a direct link: its title, its sentence and its words. */
export function WaitingIssue() {
  return (
    <div className="issue-opening" role="status" aria-label="Loading the issue">
      <Skeleton />
      <Skeleton />
      <Skeleton />
      <Skeleton />
    </div>
  );
}
