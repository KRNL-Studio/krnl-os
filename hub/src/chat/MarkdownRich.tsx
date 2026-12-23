import ReactMarkdown, { defaultUrlTransform, type Components } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useMemo, type ReactNode } from 'react';
import { aiName } from '@/lib/aiName';
import { cn } from '@/lib/utils';
import { IssueKeyLink } from './IssueKeyLink';
import { ISSUE_LINK, remarkIssueKeys, type IssueRef } from './issueKeys';
import { Wide } from './Wide';

const NO_ISSUES: ReadonlyMap<string, IssueRef> = new Map();

/** A link in a message or comment. */
const LINK = 'text-foreground underline decoration-subtle-foreground underline-offset-2 hover:decoration-foreground';

const MENTION = /<@([a-z0-9]{10,64})>/g;

const Code = ({ children }: { children?: ReactNode }) => <Wide kind="code">{children}</Wide>;
const Table = ({ children }: { children?: ReactNode }) => <Wide kind="table">{children}</Wide>;

/** Markdown with @mentions and issue keys. No raw HTML, and links open in a new tab. */
export function MarkdownRich({
  body,
  names = {},
  className,
  issues = NO_ISSUES,
  workspaceId = '',
}: {
  body: string;
  names?: Record<string, string>;
  className?: string;
  /** Keys that name an issue the reader may see, which become links. Others stay text. */
  issues?: ReadonlyMap<string, IssueRef>;
  workspaceId?: string;
}) {
  const plugins = useMemo(() => [remarkGfm, remarkIssueKeys(issues)], [issues]);
  // The same components on every render: a new function each time would be a new element type, and React would
  // remount every code block, losing its scroll and focus whenever the feed changed.
  const components = useMemo<Components>(
    () => ({
      pre: Code,
      table: Table,
      a({ href, children }) {
        if (href?.startsWith('mention:')) {
          return <span className="rounded-xs bg-fill-selected px-1 font-medium text-foreground">{children}</span>;
        }
        if (href?.startsWith(ISSUE_LINK)) {
          const issue = issues.get(href.slice(ISSUE_LINK.length));
          return issue ? <IssueKeyLink issue={issue} workspaceId={workspaceId} /> : <span>{children}</span>;
        }
        // Ink, as every link is (spec 2.4), so the underline is what says "link" (WCAG 1.4.1): drawn in text-3,
        // which reads in both themes, and in ink on hover.
        return (
          <a href={href} target="_blank" rel="noreferrer noopener" className={LINK}>
            {children}
          </a>
        );
      },
    }),
    [issues, workspaceId],
  );
  const text = body.replace(MENTION, (_, id: string) => `[@${aiName(names[id] ?? 'someone').replace(/[[\]]/g, '')}](mention:${id})`);
  return (
    <div className={cn('prose-chat', className)}>
      <ReactMarkdown
        remarkPlugins={plugins}
        urlTransform={(url) => (url.startsWith('mention:') || url.startsWith(ISSUE_LINK) ? url : defaultUrlTransform(url))}
        components={components}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
