import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { useMemo } from 'react';
import { cn } from '@/lib/utils';
import { IssueKeyLink } from './IssueKeyLink';
import { ISSUE_LINK, remarkIssueKeys, type IssueRef } from './issueKeys';

const NO_ISSUES: ReadonlyMap<string, IssueRef> = new Map();

const MENTION = /<@([a-z0-9]{10,64})>/g;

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
  const text = body.replace(MENTION, (_, id: string) => `[@${(names[id] ?? 'someone').replace(/[[\]]/g, '')}](mention:${id})`);
  return (
    <div className={cn('prose-chat', className)}>
      <ReactMarkdown
        remarkPlugins={plugins}
        urlTransform={(url) => (url.startsWith('mention:') || url.startsWith(ISSUE_LINK) ? url : defaultUrlTransform(url))}
        components={{
          pre({ children }) {
            return <div><pre tabIndex={0} role="region" aria-label="Code block">{children}</pre><p className="scroll-hint">Scroll code horizontally →</p></div>;
          },
          table({ children }) {
            return <div><div className="scroll-box" tabIndex={0} role="region" aria-label="Table"><table>{children}</table></div><p className="scroll-hint">Scroll table horizontally →</p></div>;
          },
          a({ href, children }) {
            if (href?.startsWith('mention:')) {
              return <span className="rounded-xs bg-fill-selected px-1 font-medium text-foreground">{children}</span>;
            }
            if (href?.startsWith(ISSUE_LINK)) {
              const issue = issues.get(href.slice(ISSUE_LINK.length));
              return issue ? <IssueKeyLink issue={issue} workspaceId={workspaceId} /> : <span>{children}</span>;
            }
            return (
              <a href={href} target="_blank" rel="noreferrer noopener" className="text-foreground underline decoration-border-strong underline-offset-2 hover:decoration-foreground">
                {children}
              </a>
            );
          },
        }}
      >
        {text}
      </ReactMarkdown>
    </div>
  );
}
