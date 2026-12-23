import type { ReactNode } from 'react';
import { Link } from 'react-router';
import type { LucideIcon } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { cn } from '@/lib/utils';
import { HerePrint } from '@/world/HerePrint';
import './states.css';

export type EmptyAction = {
  label: string;
  onClick?: () => void;
  href?: string;
  variant?: 'secondary' | 'attention';
  icon?: LucideIcon;
  /** It saves at once, so it is greyed out while there is no connection. */
  requiresServer?: boolean;
};

export type EmptyProps = {
  /** What is not here, or what went wrong. */
  line: string;
  /** What to do about it, or a key that does it. */
  hint?: ReactNode;
  action?: EmptyAction;
  /** More than one way on, in place of `action`. */
  children?: ReactNode;
  /** Default true: it has a whole page or column to itself. False inside a section. */
  texture?: boolean;
  /** A whole page under a large heading. */
  page?: boolean;
  /** Something broke: it is read out at once. */
  alert?: boolean;
  className?: string;
};

/** Nothing here, not found, or it broke. The page's header, filters and view switch stay. */
export function Empty({ line, hint, action, children, page, texture: panel = !page, alert, className }: EmptyProps) {
  return (
    <div
      role={alert ? 'alert' : undefined}
      data-slot={alert ? 'error-panel' : 'empty'}
      data-panel={panel || undefined}
      className={cn('empty', page && 'empty-page', className)}
    >
      <div>
        {/* A page with nothing on it yet has room for its print. A hint beside a list, or an error, does not want one. */}
        {panel && action && !alert && <HerePrint className="empty-print" />}
        <p>{line}</p>
        {hint && <small>{hint}</small>}
        {action && (
          <Button
            variant={action.variant ?? 'secondary'}
            requiresServer={action.requiresServer}
            onClick={action.onClick}
            render={action.href ? <Link to={action.href} /> : undefined}
          >
            {action.icon && <action.icon aria-hidden />}
            {action.label}
          </Button>
        )}
        {children && <div className="empty-acts">{children}</div>}
      </div>
    </div>
  );
}
