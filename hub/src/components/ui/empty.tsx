import type { ReactNode } from 'react';
import { Link } from 'react-router';
import { Button } from '@/components/ui/button';
import { TextureField } from '@/components/texture/TextureField';

/**
 * An empty state is one line (docs/design/kernel-ui-spec.md 3.14): 13/400 text-2, 96 px below the top of the space
 * the content would fill, with at most one action and an optional key hint. No title and paragraph. The page's
 * header and filters stay. A full-panel empty carries the texture; one inside a section does not.
 *
 * Contract from wave 2.0; wave 2c owns it. The old title-and-paragraph Empty is `LegacyEmpty` in
 * shell/PageHeader.tsx until wave 5.
 */
export type EmptyAction = { label: string; onClick?: () => void; href?: string; variant?: 'ghost' | 'attention' };

export type EmptyProps = {
  line: string;
  hint?: ReactNode;
  action?: EmptyAction;
  /** Default true: a full-panel empty. Pass false inside a section. */
  texture?: boolean;
};

export function Empty({ line, hint, action, texture = true }: EmptyProps) {
  return (
    <div data-slot="empty" className="relative flex flex-col items-center px-4 pt-24 pb-16 text-center">
      {texture && <TextureField surface="empty" className="absolute inset-x-0 top-0 h-full" />}
      <p className="relative text-sm text-muted-foreground">{line}</p>
      {hint && <p className="relative mt-1 text-xs text-subtle-foreground">{hint}</p>}
      {action && (
        <Button
          className="relative mt-4"
          size="sm"
          variant={action.variant ?? 'ghost'}
          onClick={action.onClick}
          render={action.href ? <Link to={action.href} /> : undefined}
        >
          {action.label}
        </Button>
      )}
    </div>
  );
}
