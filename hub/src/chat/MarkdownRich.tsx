import ReactMarkdown, { defaultUrlTransform } from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { cn } from '@/lib/utils';

const MENTION = /<@([a-z0-9]{10,64})>/g;

/** Markdown with @mentions. No raw HTML, and links open in a new tab. */
export function MarkdownRich({ body, names = {}, className }: { body: string; names?: Record<string, string>; className?: string }) {
  const text = body.replace(MENTION, (_, id: string) => `[@${(names[id] ?? 'someone').replace(/[[\]]/g, '')}](mention:${id})`);
  return (
    <div className={cn('prose-chat', className)}>
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        urlTransform={(url) => (url.startsWith('mention:') ? url : defaultUrlTransform(url))}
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
