import { ChoiceSheet } from '@/components/ui/ChoiceSheet';
import './settings-panel.css';
import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { Link } from 'react-router';
import { CircleHelp, type LucideIcon } from 'lucide-react';
import { toast } from 'sonner';
import { useServerReason } from '@/components/serverAction';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { errorText } from '@/lib/errors';
import { composing } from '@/lib/keys';
import { cn } from '@/lib/utils';

/** How long "Saved" shows beside a field (spec 3.9). */
export const SAVED_MS = 1500;

export type SettingsTab = { key: string; label: string };

/** The sections stay as they are while the chosen one changes, so a keyboard keeps its place in them. */
export function SettingsSheet({ tabs, base, current, label, children }: {
  tabs: SettingsTab[];
  base: string;
  current: string;
  label: string;
  children: ReactNode;
}) {
  const choices = (
    <nav aria-label={label}>
      {tabs.map(({ key, label }) => (
        <Link key={key} className="choice-name" to={key === tabs[0].key ? base : `${base}/${key}`}
          aria-current={key === current ? 'page' : undefined}>{label}</Link>
      ))}
    </nav>
  );
  return (
    <ChoiceSheet title="Settings" choices={choices} compact>
      {/* People, plans, devices and deleting are here, so no theme touches it beyond its colours. */}
      <div data-guard className="settings-panel" key={current}>{children}</div>
    </ChoiceSheet>
  );
}

type SectionProps = { title?: string; action?: ReactNode; children: ReactNode; className?: string };

function SectionHeading({ title, count, action }: Omit<SectionProps, 'children'> & { count?: number | string }) {
  if (!title && !action) return null;
  return (
    <div className="settings-heading mb-2 flex min-h-(--space-sm) flex-wrap items-center gap-2">
      {title && <h2 className="type-section">{title}</h2>}
      {count !== undefined && <span className="text-sm text-subtle-foreground tabular-nums">{count}</span>}
      {action && <div className="ml-auto flex items-center">{action}</div>}
    </div>
  );
}

/** Hide a group when none of its settings are available. */
export function SettingsGroup({ title, action, children, className }: SectionProps) {
  return (
    <section
      data-slot="settings-group"
      aria-label={title}
      className={cn('mt-8 first:mt-0 [&:not(:has([data-slot=settings-row]))]:hidden', className)}
    >
      <SectionHeading title={title} action={action} />
      <div className="settings-fields rounded-lg border border-border px-(--space-large)">{children}</div>
    </section>
  );
}

export function SettingsList({
  title, count, action, empty, children,
}: SectionProps & { count?: number | string; empty?: boolean }) {
  if (empty) return null;
  return (
    <section data-slot="settings-list" aria-label={title} className="mt-8 first:mt-0">
      <SectionHeading title={title} count={count} action={action} />
      {children}
    </section>
  );
}

/** Wide controls move below the label when there is little room in the sheet. */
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
  const [expanded, setExpanded] = useState(false);
  const Name = htmlFor ? 'label' : 'p';
  return (
    <div data-slot="settings-row" className={cn('border-border py-(--space-inset) not-first:border-t', className)}>
      <div
        className={cn('flex min-h-(--space-row) items-center gap-4', wide && 'max-md:flex-col max-md:items-stretch max-md:gap-2 @max-lg:flex-col @max-lg:items-stretch @max-lg:gap-2')}
      >
        {Icon && <Icon className="size-4 shrink-0 self-start mt-px -mr-1 text-faint-foreground" aria-hidden />}
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1">
            <Name htmlFor={htmlFor} className="settings-label text-sm text-foreground">
              {title}
            </Name>
            {help && (
              <Hint label={expanded ? undefined : help}>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label={`About ${typeof title === 'string' ? title.toLowerCase() : 'this setting'}`}
                  aria-expanded={expanded}
                  onClick={() => setExpanded(!expanded)}
                  className="-my-1 text-faint-foreground"
                >
                  <CircleHelp className="size-3.5" aria-hidden />
                </Button>
              </Hint>
            )}
          </div>
          {expanded && <p className="mt-1 text-sm">{help}</p>}
          {description && <p className="mt-0.5 text-xs text-muted-foreground">{description}</p>}
        </div>
        {children && <div className="settings-control flex shrink-0 items-center gap-2 max-md:flex-wrap">{children}</div>}
      </div>
      {below && <div className="mt-2.5">{below}</div>}
    </div>
  );
}

/** "Saved" for 1.5 s after each save: `flash()` shows it again. */
export function useSaved(): [boolean, () => void, () => void] {
  const [shown, setShown] = useState(false);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  useEffect(() => () => clearTimeout(timer.current), []);
  const flash = () => {
    clearTimeout(timer.current);
    setShown(true);
    timer.current = setTimeout(() => setShown(false), SAVED_MS);
  };
  const clear = () => {
    clearTimeout(timer.current);
    setShown(false);
  };
  return [shown, flash, clear];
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
  const reason = useServerReason();
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [saved, flash, clearSaved] = useSaved();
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
    clearSaved();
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
    if (reason && editing && clean(draft) !== base.current) {
      toast.error(reason);
      return;
    }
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
      <Saved shown={saved && !editing} className="absolute top-1/2 right-3 -translate-y-1/2" />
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
  const reason = useServerReason();
  const [draft, setDraft] = useState(value);
  const [editing, setEditing] = useState(false);
  const [saved, flash, clearSaved] = useSaved();
  const [given, setGiven] = useState(value);
  if (given !== value) {
    setGiven(value);
    if (!editing) setDraft(value);
  }
  const commit = async () => {
    const next = draft.trim();
    if (reason && next !== value.trim()) {
      toast.error(reason);
      return;
    }
    setEditing(false);
    if (next === value.trim()) return;
    clearSaved();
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
      <Saved shown={saved && !editing} className="absolute right-3 bottom-2" />
    </div>
  );
}
