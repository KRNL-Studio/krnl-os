import type { ReactNode } from 'react';

/**
 * One section of Settings, the same on every tab: a 15px heading, a line on what it does, at most one action at its
 * right, then its content (a Card, a Card of rows, or a table in a Card). A section that is only a button, such as
 * Leave workspace, puts the button there on its own. Same spacing as the sections in SettingsDeletion.tsx.
 */
export function SettingsSection({
  title,
  desc,
  action,
  id,
  children,
}: {
  title: string;
  desc?: ReactNode;
  action?: ReactNode;
  /** The heading's id, for a region named by it. */
  id?: string;
  children: ReactNode;
}) {
  return (
    <div className="mb-10">
      <div className="flex flex-wrap items-end gap-x-6 gap-y-3">
        <div className="min-w-0 flex-1 basis-80">
          <h2 id={id} className="text-md font-semibold">
            {title}
          </h2>
          {desc && <p className="mt-1 max-w-2xl text-base text-pretty text-muted-foreground">{desc}</p>}
        </div>
        {action && <div className="flex shrink-0 gap-2">{action}</div>}
      </div>
      <div className="mt-4">{children}</div>
    </div>
  );
}
