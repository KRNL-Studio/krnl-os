import { lazy, Suspense, useContext } from 'react';
import { cn } from '@/lib/utils';
import { WorkspaceContext } from '@/shell/workspace';
import { IssueKeyLink } from './IssueKeyLink';
import { useIssueKeys } from './useIssueKeys';
import { keysIn, splitKeys, type IssueRef } from './issueKeys';

// The markdown parser is ~40 KB gzipped, so it loads only when a message needs it.
const MarkdownRich = lazy(() => import('./MarkdownRich').then((m) => ({ default: m.MarkdownRich })));

const MENTION = /<@([a-z0-9]{10,64})>/g;
// Anything markdown could turn into something other than the same text.
const RICH = /[*_`~#>[\]()|!\\<&\n]|:\/\/|www\.|^\s*([-+]|\d+[.)])\s|^\s{4}/;
const MENTION_NAMES = (s: string, names: Record<string, string>) => {
  const out: (string | { id: string; name: string })[] = [];
  let last = 0;
  for (const m of s.matchAll(MENTION)) {
    out.push(s.slice(last, m.index), { id: m[1], name: names[m[1]] ?? 'someone' });
    last = m.index + m[0].length;
  }
  out.push(s.slice(last));
  return out;
};

type Props = { body: string; names?: Record<string, string>; className?: string };
type Issues = { issues: ReadonlyMap<string, IssueRef>; workspaceId: string };
const NO_ISSUES: Issues = { issues: new Map(), workspaceId: '' };

/** Markdown with @mentions, and issue keys such as WR-12 as links when they name an issue the reader may see.
 *  Plain one-liners render directly; the rest wait for the parser. */
export function Markdown(props: Props) {
  const workspace = useContext(WorkspaceContext);
  const keys = workspace ? keysIn(props.body.replace(MENTION, '')) : [];
  if (!workspace || !keys.length) return <Body {...props} {...NO_ISSUES} />;
  return <WithIssues {...props} workspaceId={workspace.workspace._id} keys={keys} />;
}

function WithIssues({ keys, workspaceId, ...props }: Props & { keys: string[]; workspaceId: string }) {
  const issues = useIssueKeys(workspaceId, keys);
  return <Body {...props} issues={issues} workspaceId={workspaceId} />;
}

/** Plain text with the keys that name a known issue as links. */
function Linked({ text, issues, workspaceId }: Issues & { text: string }) {
  return splitKeys(text, issues).map((part, i) =>
    typeof part === 'string' ? part : <IssueKeyLink key={i} issue={part} workspaceId={workspaceId} />,
  );
}

function Body({ body, names = {}, className, issues, workspaceId }: Props & Issues) {
  const stripped = body.replace(MENTION, '');
  if (!RICH.test(stripped)) {
    return (
      <div className={cn('prose-chat', className)}>
        <p>
          {MENTION_NAMES(body, names).map((part, i) =>
            typeof part === 'string' ? (
              <Linked key={i} text={part} issues={issues} workspaceId={workspaceId} />
            ) : (
              <span key={i} className="rounded-xs bg-fill-selected px-1 font-medium text-foreground">
                @{part.name}
              </span>
            ),
          )}
        </p>
      </div>
    );
  }
  return (
    <Suspense fallback={<div className={cn('prose-chat', className)}><p className="whitespace-pre-wrap">{body.replace(MENTION, (_, id: string) => `@${names[id] ?? 'someone'}`)}</p></div>}>
      <MarkdownRich body={body} names={names} className={className} issues={issues} workspaceId={workspaceId} />
    </Suspense>
  );
}
