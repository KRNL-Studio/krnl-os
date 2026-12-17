import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { ChevronRight, CircleHelp, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { List, ListRow } from '@/components/ui/list-row';
import { PageBody } from '@/shell/PageHeader';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';

/*
 * The parts every settings page is built from (docs/design/kernel-ui-spec.md 7, Settings and Project settings):
 * a 176 px nav, a 32 px gap and a 640 px content column, the pair centred; a 20/600 title at the top of the content;
 * groups as hairline cards (the one exception to "no boxes in boxes", principle 2) holding 56 px rows with the
 * control on the right; and fields that save on blur and Enter, with "Saved" for 1.5 s, never a Save button.
 */

/** How long "Saved" shows beside a field (spec 3.9). */
export const SAVED_MS = 1500;

export type SettingsTab = { key: string; label: string };

/** The settings nav: 28 px rows, text-2, the current one on the selected fill. */
export function SettingsNav({
  tabs,
  current,
  hrefOf,
  label,
}: {
  tabs: SettingsTab[];
  current: string;
  hrefOf: (key: string) => string;
  label: string;
}) {
  return (
    <nav
      aria-label={label}
      data-slot="settings-nav"
      className="flex w-44 shrink-0 flex-col gap-px self-start md:sticky md:top-17 max-md:hidden"
    >
      {tabs.map((t) => (
        <Link
          key={t.key}
          to={hrefOf(t.key)}
          aria-current={t.key === current ? 'page' : undefined}
          className={cn(
            'flex h-7 items-center rounded-md px-2 text-sm text-muted-foreground transition-colors duration-(--dur-fast) select-none hover:bg-fill-hover hover:text-foreground hover:duration-0',
            t.key === current && 'bg-fill-selected font-medium text-foreground hover:bg-fill-selected',
          )}
        >
          {t.label}
        </Link>
      ))}
    </nav>
  );
}

/** On a phone the nav is a page of its own: one row per tab, each opening its tab as a page with a back arrow. */
export function SettingsNavPage({
  tabs,
  hrefOf,
  label,
}: {
  tabs: SettingsTab[];
  hrefOf: (key: string) => string;
  label: string;
}) {
  return (
    <PageBody width="read">
      <List aria-label={label} density="compact" trailingColumns={['16px']}>
        {tabs.map((t) => (
          <ListRow
            key={t.key}
            title={t.label}
            href={hrefOf(t.key)}
            trailing={[<ChevronRight key="go" className="size-4 text-faint-foreground" aria-hidden />]}
          />
        ))}
      </List>
    </PageBody>
  );
}

/**
 * The page under a settings header: the nav and the content, centred as a pair (176 + 32 + 640) in a `list` column. On a
 * phone the nav is its own page, so only the content shows. The title is the tab's name, 20/600; on a phone the header
 * says it.
 */
export function SettingsFrame({ nav, title, children }: { nav: ReactNode; title: string; children: ReactNode }) {
  return (
    <PageBody width="list">
      {/* The content grows to its 640 and stops; what is left of the column goes either side of the pair. */}
      <div className="flex justify-center gap-8">
        {nav}
        <div data-slot="settings-content" className="min-w-0 max-w-160 flex-1">
          <h1 className="type-title mb-6 max-md:hidden">{title}</h1>
          {/* Its own box, so the first group is `first:` and starts at the top on a phone, where the title is hidden. */}
          <div>{children}</div>
        </div>
      </div>
    </PageBody>
  );
}

/**
 * A group of settings: an optional 15/500 heading with one action at its right, then a hairline card of rows. A group
 * whose rows all render nothing is not shown.
 */
export function SettingsGroup({
  title,
  action,
  children,
  className,
}: {
  title?: string;
  action?: ReactNode;
  children: ReactNode;
  className?: string;
}) {
  return (
    <section
      data-slot="settings-group"
      aria-label={title}
      className={cn('mt-8 first:mt-0 [&:not(:has([data-slot=settings-row]))]:hidden', className)}
    >
      {(title || action) && (
        <div className="mb-3 flex h-7 items-center gap-2">
          {title && <h2 className="type-section">{title}</h2>}
          {action && <div className="ml-auto flex items-center">{action}</div>}
        </div>
      )}
      <div className="rounded-lg border border-border px-4">{children}</div>
    </section>
  );
}

/**
 * A heading over a list in a settings page: the same 15/500 heading as a group, with an optional count and one ghost
 * action, but the rows sit straight on the panel (principle 2). Renders nothing when `empty`.
 */
export function SettingsList({
  title,
  count,
  action,
  empty,
  children,
}: {
  title?: string;
  count?: number | string;
  action?: ReactNode;
  empty?: boolean;
  children: ReactNode;
}) {
  if (empty) return null;
  return (
    <section data-slot="settings-list" aria-label={title} className="mt-8 first:mt-0">
      {(title || action) && (
        <div className="mb-2 flex h-7 items-center gap-2">
          {title && <h2 className="type-section">{title}</h2>}
          {count !== undefined && <span className="text-sm text-subtle-foreground tabular-nums">{count}</span>}
          {action && <div className="ml-auto flex items-center">{action}</div>}
        </div>
      )}
      {children}
    </section>
  );
}

/**
 * One setting: its name (13/18 text-1), one line of description (12/16 text-2, at most 80 characters), and its control
 * on the right. 56 px with a description. `help` puts the longer story in a Hint behind a 14 px question mark (copy
 * rule 2). `wide` controls (text fields) go under the name on a phone. `below` is content the full width of the row,
 * such as a textarea or a progress bar.
 */
export function SettingsRow({
  title,
  icon: Icon,
  description,
  help,
  htmlFor,
  wide,
  below,
  children,
  className,
}: {
  title: ReactNode;
  /** A 16 px text-4 icon before the name and the description, which both line up after it. */
  icon?: LucideIcon;
  description?: ReactNode;
  help?: string;
  htmlFor?: string;
  wide?: boolean;
  below?: ReactNode;
  children?: ReactNode;
  className?: string;
}) {
  const Name = htmlFor ? 'label' : 'p';
  return (
    <div data-slot="settings-row" className={cn('border-border py-2.5 not-first:border-t', className)}>
      <div
        className={cn('flex min-h-9 items-center gap-4', wide && 'max-md:flex-col max-md:items-stretch max-md:gap-2')}
      >
        {Icon && <Icon className="size-4 shrink-0 self-start mt-px -mr-1 text-faint-foreground" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <Name htmlFor={htmlFor} className="text-sm text-foreground">
              {title}
            </Name>
            {help && (
              <Hint label={help}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`About ${typeof title === 'string' ? title.toLowerCase() : 'this setting'}`}
                  className="-my-1 text-faint-foreground"
                >
                  <CircleHelp className="size-3.5" aria-hidden />
                </Button>
              </Hint>
            )}
          </div>
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
        </div>
        {children && <div className="flex shrink-0 items-center gap-2 max-md:flex-wrap">{children}</div>}
      </div>
      {below && <div className="mt-2.5">{below}</div>}
    </div>
  );
}

/** "Saved" for 1.5 s after each save: `flash()` shows it again. */
export function useSaved(): [boolean, () => void] {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = () => {
    clearTimeout(timer.current);
    setShown(true);
    timer.current = setTimeout(() => setShown(false), SAVED_MS);
  };
  return [shown, flash];
}

/** The word itself, 12 text-3, announced politely. */
export function Saved({ shown, className }: { shown: boolean; className?: string }) {
  return (
    <span aria-live="polite" className={cn('pointer-events-none text-xs text-subtle-foreground', className)}>
      {shown ? 'Saved' : ''}
    </span>
  );
}

type AutosaveProps = {
  'id': string;
  /** The saved value. The field follows it until someone types. */
  'value': string;
  /** Saves a changed value. Throwing puts the saved value back and says why; resolving to `false` puts it back quietly. */
  'onSave': (next: string) => Promise<unknown>;
  /** Shapes what is typed before it is compared and saved, such as an issue key's capitals. */
  'clean'?: (typed: string) => string;
  /** An empty value is put back rather than saved. */
  'required'?: boolean;
  'disabled'?: boolean;
  'className'?: string;
  'inputClassName'?: string;
  'placeholder'?: string;
  'maxLength'?: number;
  'aria-label'?: string;
  'aria-describedby'?: string;
};

/**
 * A text field that saves itself on blur and on Enter (spec 3.9): no Save button, "Saved" inside its right edge for
 * 1.5 s. Escape puts the saved value back. A refused save puts it back too, with a toast that says why.
 */
export function AutosaveInput({
  id,
  value,
  onSave,
  clean = (t) => t.trim(),
  required = true,
  disabled,
  className,
  inputClassName,
  placeholder,
  maxLength,
  ...aria
}: AutosaveProps) {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [saved, flash] = useSaved();
  const busy = useRef(false);
  // The value the server holds as far as this field knows: the last value it gave, or the last save that went through.
  const base = useRef(value);
  useEffect(() => {
    base.current = value;
  }, [value]);
  // An edit left while a save is still on its way, saved once that one finishes rather than dropped.
  const queued = useRef<string | null>(null);
  // The value on its way to the server, which Escape goes back to while it is.
  const sending = useRef<string | null>(null);
  // The latest props. A queued edit was typed against what the field shows now, so it saves with today's onSave,
  // not the one from the render that started the first save (another project's, if the page moved on).
  const latest = useRef({ value, onSave, required });
  useLayoutEffect(() => {
    latest.current = { value, onSave, required };
  });
  // A new value from the server shows unless someone is typing. A save keeps what was typed until the server's copy
  // arrives, so the field never flicks back to the old value in between.
  const [given, setGiven] = useState(value);
  if (given !== value) {
    setGiven(value);
    if (!editing) setDraft(value);
  }
  const save = async (next: string): Promise<void> => {
    if (busy.current) {
      // The value on its way already is the latest edit (Escape went back to it): nothing more to send after it.
      queued.current = next === sending.current ? null : next;
      return;
    }
    const { value: from, onSave: send, required: needed } = latest.current;
    if (next === base.current || (needed && !next)) return setDraft(base.current);
    busy.current = true;
    sending.current = next;
    setDraft(next);
    try {
      // `false` is a save the person called off (a confirm they declined): put the value back, say nothing.
      if ((await send(next)) === false) setDraft(base.current);
      else {
        // Only while the field still shows what it saved to: a new value from the server meanwhile is the base now.
        if (latest.current.value === from) base.current = next;
        flash();
      }
    } catch (e) {
      setDraft(base.current);
      toast.error(errorText(e));
    } finally {
      busy.current = false;
      sending.current = null;
      const later = queued.current;
      queued.current = null;
      if (later !== null) void save(later);
    }
  };
  const commit = () => {
    setEditing(false);
    return save(clean(draft));
  };
  return (
    <div className={cn('relative', className)}>
      <Input
        id={id}
        value={draft}
        disabled={disabled}
        placeholder={placeholder}
        maxLength={maxLength}
        autoComplete="off"
        onChange={(e) => {
          setEditing(true);
          setDraft(e.target.value);
        }}
        onBlur={() => void commit()}
        onKeyDown={(e) => {
          if (e.key === 'Enter' && !composing(e)) {
            e.preventDefault();
            e.currentTarget.blur();
          } else if (e.key === 'Escape' && editing) {
            e.preventDefault();
            e.stopPropagation();
            setEditing(false);
            // Back to what the server holds, or to the save still on its way, so leaving the field saves nothing new.
            setDraft(sending.current ?? base.current);
          }
        }}
        className={cn('pr-14', inputClassName)}
        {...aria}
      />
      <Saved shown={saved} className="absolute top-1/2 right-3 -translate-y-1/2" />
    </div>
  );
}

/** A textarea that saves on blur, as AutosaveInput does; Enter is a new line here. */
export function AutosaveTextarea({
  id,
  value,
  onSave,
  disabled,
  className,
  placeholder,
  maxLength,
  rows = 3,
  ...aria
}: Omit<AutosaveProps, 'clean' | 'required' | 'inputClassName'> & { rows?: number }) {
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [saved, flash] = useSaved();
  const [given, setGiven] = useState(value);
  if (given !== value) {
    setGiven(value);
    if (!editing) setDraft(value);
  }
  const commit = async () => {
    setEditing(false);
    const next = draft.trim();
    if (next === value.trim()) return;
    try {
      await onSave(next);
      flash();
    } catch (e) {
      setDraft(value);
      toast.error(errorText(e));
    }
  };
  return (
    <div className={cn('relative', className)}>
      <Textarea
        id={id}
        value={draft}
        rows={rows}
        disabled={disabled}
        placeholder={placeholder}
        maxLength={maxLength}
        onChange={(e) => {
          setEditing(true);
          setDraft(e.target.value);
        }}
        onBlur={() => void commit()}
        {...aria}
      />
      <Saved shown={saved} className="absolute right-3 bottom-2" />
    </div>
  );
}
