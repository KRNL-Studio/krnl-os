import { forwardRef, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { ArrowUp, Check, CircleHelp } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { useRunAvailability } from '@/agents/useRunAvailability';

export type ComposerHandle = { focus: () => void; setText: (s: string) => void };

type Candidate = { id: string; name: string; kind: 'human' | 'agent'; avatarUrl?: string };

/** Everyone who can be @mentioned in this workspace. */
export function useMentionables(): Candidate[] {
  const w = useWorkspace();
  const rows = useQuery(api.members.mentionable, { workspaceId: w.workspace._id });
  return useMemo(() => rows ?? [], [rows]);
}

/** Turn the @Name text people typed back into `<@id>` tokens for the names they picked. */
export function encodeMentions(text: string, picked: Map<string, string>) {
  let out = text;
  // Longest names first, so "@Rohit Goyal" wins over "@Rohit".
  for (const [name, id] of [...picked].sort((a, b) => b[0].length - a[0].length)) {
    out = out.split('@' + name).join(`<@${id}>`);
  }
  return out;
}

export function decodeMentions(body: string, names: Record<string, string>) {
  const picked = new Map<string, string>();
  const text = body.replace(/<@([a-z0-9]{10,64})>/g, (_, id: string) => {
    const n = names[id] ?? 'someone';
    picked.set(n, id);
    return '@' + n;
  });
  return { text, picked };
}

export const Composer = forwardRef<
  ComposerHandle,
  {
    placeholder: string;
    onSend: (body: string, opts: { needsReply: boolean }) => Promise<unknown>;
    disabled?: boolean;
    onArrowUpEmpty?: () => void;
    allowQuestion?: boolean;
    initial?: { text: string; picked: Map<string, string> };
    onCancel?: () => void;
    compact?: boolean;
  }
>(function Composer({ placeholder, onSend, disabled, onArrowUpEmpty, allowQuestion = true, initial, onCancel, compact }, ref) {
  const people = useMentionables();
  const availability = useRunAvailability();
  const [text, setText] = useState(initial?.text ?? '');
  const [question, setQuestion] = useState(false);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  const picked = useRef(new Map<string, string>(initial?.picked ?? []));
  const area = useRef<HTMLTextAreaElement>(null);

  useLayoutEffect(() => {
    const el = area.current;
    if (!el) return;
    const resize = () => {
      el.style.height = 'auto';
      el.style.height = Math.min(el.scrollHeight, 240) + 'px';
    };
    resize();
    window.addEventListener('resize', resize);
    return () => window.removeEventListener('resize', resize);
  }, [text]);

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    setText: (s: string) => setText(s),
  }));

  const matches = useMemo(() => {
    if (!query) return [];
    const q = query.q.toLowerCase();
    return people.filter((p) => p.name.toLowerCase().includes(q)).slice(0, 6);
  }, [people, query]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setText(value);
    const caret = e.target.selectionStart;
    const before = value.slice(0, caret);
    const m = /(^|\s)@([^\s@]{0,30})$/.exec(before);
    if (m) {
      setQuery({ start: caret - m[2].length - 1, q: m[2] });
      setActive(0);
    } else setQuery(null);
  };

  const pick = (c: Candidate) => {
    if (!query) return;
    const caret = area.current?.selectionStart ?? text.length;
    const next = text.slice(0, query.start) + '@' + c.name + ' ' + text.slice(caret);
    picked.current.set(c.name, c.id);
    setText(next);
    setQuery(null);
    requestAnimationFrame(() => {
      const pos = query.start + c.name.length + 2;
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  const send = async () => {
    const body = encodeMentions(text.trim(), picked.current);
    if (!body) return;
    // Clear at once so the next message can be typed; put it back if sending fails.
    const kept = { text, question, picked: new Map(picked.current) };
    setText('');
    setQuestion(false);
    picked.current.clear();
    if (area.current) area.current.style.height = 'auto';
    try {
      await onSend(body, { needsReply: question });
    } catch {
      setText((now) => (now ? now : kept.text));
      setQuestion(kept.question);
      kept.picked.forEach((id, name) => picked.current.set(name, id));
    }
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (query && matches.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => (a + 1) % matches.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (a - 1 + matches.length) % matches.length); return; }
      if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); pick(matches[active]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setQuery(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
      e.preventDefault();
      void send();
      return;
    }
    if (e.key === 'Escape' && onCancel) { e.preventDefault(); onCancel(); return; }
    if (e.key === 'ArrowUp' && !text && onArrowUpEmpty) { e.preventDefault(); onArrowUpEmpty(); }
  };

  const listId = useId();

  return (
    <div className={cn('relative rounded-xl bg-card shadow-raised transition-shadow focus-within:ring-2 focus-within:ring-ring/35', compact && 'rounded-md', !onCancel && 'max-md:flex max-md:items-end max-md:rounded-[22px] max-md:p-1')}>
      {query && matches.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-20 mb-1 max-h-[min(280px,45vh)] w-72 max-w-full overflow-y-auto rounded-xl border bg-popover p-1 shadow-raised">
          {matches.map((c, i) => {
            const reason = c.kind === 'agent' ? availability?.find((a) => a.agentId === c.id)?.access.reason : undefined;
            return (
            <li
              key={c.id}
              role="option"
              aria-selected={i === active}
              onPointerDown={(e) => { e.preventDefault(); pick(c); }}
              tabIndex={0}
              onKeyDown={(e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); pick(c); } }}
              className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-base', i === active && 'bg-muted')}
            >
              <Avatar name={c.name} url={c.avatarUrl} agent={c.kind === 'agent'} size={20} />
              <span className="min-w-0 flex-1"><span className="block truncate">{c.name}</span>
                {reason && <span className="block text-xs text-muted-foreground">Run unavailable: {reason} You can still mention this agent.</span>}
              </span>
              {c.kind === 'agent' && !reason && <span className="ml-auto text-xs text-muted-foreground">agent</span>}
            </li>
          ); })}
        </ul>
      )}
      <textarea
        ref={area}
        value={text}
        onChange={onChange}
        onKeyDown={onKeyDown}
        placeholder={disabled ? 'You can read this channel but not post in it' : placeholder}
        disabled={disabled}
        rows={1}
        aria-label={placeholder}
        aria-autocomplete="list"
        aria-controls={query ? listId : undefined}
        className={cn('block max-h-60 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed', !onCancel && 'max-md:min-h-11 max-md:min-w-0 max-md:flex-1 max-md:px-2 max-md:py-[11px] max-md:leading-[22px]')}
      />
      <div className={cn('flex items-center gap-1 px-2 pb-1.5', !onCancel && 'max-md:contents')}>
        {allowQuestion && (
          <Button
            type="button"
            variant={question ? 'secondary' : 'ghost'}
            size="xs"
            className={cn('max-md:order-first max-md:rounded-full', question ? 'max-md:px-3.5' : 'max-md:size-11 max-md:p-0 max-md:text-muted-foreground')}
            aria-pressed={question}
            onClick={() => setQuestion((q) => !q)}
            disabled={disabled}
            title="Ask a question that needs an answer: it goes to the inbox of whoever you mention"
          >
            <CircleHelp className="max-md:size-5" /> <span className={cn(!question && 'max-md:sr-only')}>{question ? 'Needs reply' : 'Ask'}</span>
          </Button>
        )}
        <span data-mobile-hide className="ml-auto hidden text-xs text-muted-foreground md:inline">
          <kbd className="font-sans">Enter</kbd> to send · <kbd className="font-sans">Shift+Enter</kbd> new line · <kbd className="font-sans">@</kbd> mention
        </span>
        {onCancel && (
          <Button type="button" size="xs" variant="ghost" className="max-md:border-y-4 max-md:px-3" onClick={onCancel}>Cancel</Button>
        )}
        <Button
          type="button"
          className={cn('composer-send group/send ml-auto md:ml-0', onCancel && 'max-md:border-y-4 max-md:px-3 max-md:shadow-none', !onCancel && 'max-md:order-last max-md:size-11 max-md:rounded-full max-md:bg-transparent max-md:bg-none max-md:p-0 max-md:shadow-none max-md:hover:bg-transparent max-md:disabled:opacity-100')}
          size={onCancel ? 'sm' : 'icon-sm'}
          aria-label={onCancel ? 'Save changes' : 'Send'}
          onClick={() => void send()}
          disabled={disabled || !text.trim()}
        >
          {onCancel ? (
            <><Check /> Save</>
          ) : (
            <span className="contents max-md:grid max-md:size-9 max-md:place-items-center max-md:rounded-full max-md:bg-primary max-md:text-primary-foreground max-md:shadow-sm max-md:transition-colors max-md:group-disabled/send:bg-muted max-md:group-disabled/send:text-muted-foreground max-md:group-disabled/send:shadow-none">
              <ArrowUp className="max-md:size-[18px]" />
            </span>
          )}
        </Button>
      </div>
    </div>
  );
});
