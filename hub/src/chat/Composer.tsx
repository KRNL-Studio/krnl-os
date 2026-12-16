import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { ArrowUp, Check, CircleHelp } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { isFormCandidate } from '@/lib/members';
import { useNoRun, useRunAvailability } from '@/agents/useRunAvailability';
import { encodeMentions, mentionedIds, shiftMentions, type Mention } from './mentionText';
import { landedChatDraft, readChatDraft, writeChatDraft, type Unsent } from './drafts';
import { NO_ONE_MENTIONED } from './feed';
import { agentDevice, agentOwnName, matchMentions, type Candidate } from './mentionPicker';
import { agentsToConfirm, skipAgents, skippedAgents } from './confirmAgents';
import { RunConfirm } from './RunConfirm';
import { composing } from '@/lib/keys';
import './chat.css';
import type { UploadTarget } from '@/knowledge/attachments';
import { AttachButton, UploadTray } from '@/attachments/AttachUI';
import { useAttachLimits, useFileDrop, useUploads } from '@/attachments/useUploads';
import type { FileArg } from '@/attachments/files';

export type ComposerHandle = { focus: () => void; setText: (s: string) => void };

/** Everyone who can be @mentioned or assigned in this workspace: not a database form's identity. */
export function useMentionables(): Candidate[] {
  const w = useWorkspace();
  const rows = useQuery(api.members.mentionable, { workspaceId: w.workspace._id });
  return useMemo(() => (rows ?? []).filter((c) => !isFormCandidate(c)), [rows]);
}

export const Composer = forwardRef<
  ComposerHandle,
  {
    placeholder: string;
    onSend: (body: string, opts: { needsReply: boolean; files: FileArg[] }) => Promise<unknown>;
    disabled?: boolean;
    /** Whether this person may post is not known yet: the box waits, without saying they cannot. */
    pending?: boolean;
    onArrowUpEmpty?: () => void;
    allowQuestion?: boolean;
    initial?: { text: string; mentions: Mention[] };
    onCancel?: () => void;
    compact?: boolean;
    /** The project of the channel or issue, whose agents access decides whether a mention starts a run. */
    projectId?: string;
    /** What the box and its button are called, where a placeholder and "Send" would not say. */
    label?: string;
    action?: string;
    /** A mention here only tells them, so nobody is asked before a run starts. */
    noRuns?: boolean;
    /** The channel or issue files are uploaded for. Without it, or where the backend takes no files, the box
     *  offers no way to attach. */
    attach?: UploadTarget;
    /** Where the half-written message is kept on this device (drafts.ts), so a reload brings it back. Set it on the
     *  box of a channel or thread; an edit or comment box keeps none. Read once, when the box opens. */
    draft?: string;
  }
>(function Composer({ placeholder, onSend, disabled: readOnly, pending, onArrowUpEmpty, allowQuestion = true, initial, onCancel, compact, projectId, label, action, noRuns, attach, draft }, ref) {
  const disabled = readOnly || pending;
  const limits = useAttachLimits();
  const uploads = useUploads(attach ?? null, attach ? limits : null);
  const fileDrop = useFileDrop(uploads, disabled);
  const people = useMentionables();
  const availability = useRunAvailability();
  const noRun = useNoRun(projectId);
  const [kept] = useState(() => (draft ? readChatDraft(draft) : null));
  const [text, setText] = useState(initial?.text ?? kept?.text ?? '');
  const [question, setQuestion] = useState(kept?.question ?? false);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  const [unsent, setUnsent] = useState<Unsent[]>(kept?.unsent ?? []);
  // Agents this message would start a run of, while the person is asked. `n` makes each ask a fresh dialog.
  const [asking, setAsking] = useState<{ agents: Candidate[]; open: boolean; n: number } | null>(null);
  const mentions = useRef<Mention[]>(initial?.mentions ?? kept?.mentions ?? []);
  // The same list for rendering: the warning on a question that mentions no one reads it.
  const [mentionList, setMentionList] = useState<Mention[]>(() => initial?.mentions ?? kept?.mentions ?? []);
  const remember = (list: Mention[]) => {
    mentions.current = list;
    setMentionList(list);
  };
  // A message waits for its files: none still uploading, none that failed and is still in the box.
  const filesSettled = !uploads.busy && !uploads.failed;
  const [sendingFiles, setSendingFiles] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // The text as last rendered, for a send that fails after the box has been reused.
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  });

  // Messages on their way. They stay in the kept draft, set aside, until they land: a reload, or a box that closes
  // before a send fails, does not lose them.
  const flying = useRef<Unsent[]>([]);
  // Keep the box on this device as it changes. A send that fails puts the text back (or aside), and so back into it.
  useEffect(() => {
    if (draft) writeChatDraft(draft, { text, question, mentions: mentions.current, unsent: [...unsent, ...flying.current] });
  }, [draft, text, question, unsent]);

  // Sized to its text, again when "Needs reply" takes room beside it and the same text wraps onto another line.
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
  }, [text, question]);

  useImperativeHandle(ref, () => ({
    focus: () => area.current?.focus(),
    setText: (s: string) => {
      remember([]);
      setText(s);
    },
  }));

  // People first, then agents in their own section. One list, so arrow keys walk through both.
  const found = useMemo(() => (query ? matchMentions(people, query.q) : { people: [], agents: [] }), [people, query]);
  const matches = useMemo(() => [...found.people, ...found.agents], [found]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    remember(shiftMentions(mentions.current, text, value));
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
    const start = query.start;
    remember([...shiftMentions(mentions.current, text, next), { id: c.id, name: c.name, start, end: start + c.name.length + 1 }]);
    setText(next);
    setQuery(null);
    requestAnimationFrame(() => {
      const pos = start + c.name.length + 2;
      area.current?.focus();
      area.current?.setSelectionRange(pos, pos);
    });
  };

  /** Send what is in the box, asking first if it would start a run of an agent. */
  const send = async () => {
    const body = encodeMentions(text, mentions.current).trim();
    // While it asks, an Enter that reaches the box before the question takes focus does not ask again.
    if ((!body && !uploads.ready.length) || asking?.open || !filesSettled) return;
    // Editing a message only starts runs for agents it newly names (the server does the same).
    const agents = noRuns
      ? []
      : agentsToConfirm(body, people, {
          already: new Set(initial?.mentions.map((m) => m.id)),
          skipped: skippedAgents(),
          unavailable: noRun,
        });
    if (agents.length) {
      setAsking((a) => ({ agents, open: true, n: (a?.n ?? 0) + 1 }));
      return;
    }
    await deliver();
  };

  const deliver = async () => {
    const body = encodeMentions(text, mentions.current).trim();
    const files = uploads.ready;
    if ((!body && !files.length) || !filesSettled || sendingFiles) return;
    // Clear at once so the next message can be typed; put it back if sending fails. Files stay in the box
    // until the message carrying them has landed.
    const sent: Unsent = { text, question, mentions: mentions.current };
    if (body) flying.current = [...flying.current, sent];
    setText('');
    setQuestion(false);
    remember([]);
    if (area.current) area.current.style.height = 'auto';
    if (files.length) setSendingFiles(true);
    try {
      await onSend(body, { needsReply: sent.question, files });
      if (files.length) uploads.clear();
      if (draft && body) landedChatDraft(draft, sent);
    } catch {
      // A box that has closed cannot take it back: the kept draft still holds it, set aside.
      if (!body) return;
      if (!latest.current.trim()) restore(sent);
      else setUnsent((list) => [...list, sent]);
    } finally {
      flying.current = flying.current.filter((x) => x !== sent);
      if (files.length) setSendingFiles(false);
    }
  };

  /** Put a failed send back in the box. */
  const restore = (s: Unsent) => {
    setText(s.text);
    setQuestion(s.question);
    remember(s.mentions);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (query && matches.length) {
      if (e.key === 'ArrowDown') { e.preventDefault(); setActive((a) => (a + 1) % matches.length); return; }
      if (e.key === 'ArrowUp') { e.preventDefault(); setActive((a) => (a - 1 + matches.length) % matches.length); return; }
      if ((e.key === 'Enter' && !composing(e)) || e.key === 'Tab') { e.preventDefault(); pick(matches[active]); return; }
      if (e.key === 'Escape') { e.preventDefault(); setQuery(null); return; }
    }
    if (e.key === 'Enter' && !e.shiftKey && !composing(e)) {
      e.preventDefault();
      void send();
      return;
    }
    if (e.key === 'Escape' && onCancel) { e.preventDefault(); onCancel(); return; }
    if (e.key === 'ArrowUp' && !text && onArrowUpEmpty) { e.preventDefault(); onArrowUpEmpty(); }
  };

  const listId = useId();
  // The list is the box's popup: a screen reader hears the person or agent the arrow keys move to. The box keeps its
  // own role (a textarea may take no other), so it is still the message box, not a combo box, when no list is open.
  const listOpen = !!query && matches.length > 0;
  const optionId = (i: number) => `${listId}-opt-${i}`;

  const filled = !!text.trim() || uploads.ready.length > 0;
  // A question goes to whoever it mentions. With nobody mentioned it reaches no one: say so before it is sent.
  const unasked = allowQuestion && !onCancel && question && filled && !mentionedIds(encodeMentions(text, mentionList)).length;
  const sendButton = (
    <Hint label={onCancel ? null : uploads.busy ? 'Wait for the files to upload' : uploads.failed ? 'Remove the files that did not upload first' : 'Send'}>
      <Button
        type="button"
        variant={onCancel || filled ? 'primary' : 'ghost'}
        size={onCancel ? 'sm' : 'icon-sm'}
        className={cn('composer-send', !onCancel && 'touch-face', !onCancel && !filled && 'text-faint-foreground')}
        aria-label={action ?? (onCancel ? 'Save changes' : 'Send')}
        onClick={() => void send()}
        disabled={disabled || !filled || !filesSettled || sendingFiles}
      >
        {onCancel ? <><Check /> {action ?? 'Save'}</> : <ArrowUp />}
      </Button>
    </Hint>
  );

  return (
    <div
      data-composer
      data-field-frame
      // Send is at the right end, where toasts sit: they rise above the box (src/shell/toastRoom.ts).
      data-toast-clear
      className={cn(
        'relative rounded-lg border border-input bg-card transition-colors duration-(--dur-fast) hover:border-border-strong hover:duration-0',
        !onCancel && 'flex flex-wrap items-end',
        disabled && 'hover:border-input',
        fileDrop.over && 'border-primary',
      )}
      onDragOver={fileDrop.onDragOver}
      onDragLeave={fileDrop.onDragLeave}
      onDrop={fileDrop.onDrop}
    >
      {fileDrop.over && (
        <span className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-lg bg-card/90 text-sm font-medium">
          Drop to attach
        </span>
      )}
      <UploadTray uploads={uploads} className="w-full px-2 pt-2" />
      {/* Always there, so a screen reader hears the warning when it appears. */}
      <div role="status" className="w-full">
        {unasked && (
          <p data-unasked className="flex items-center gap-1.5 px-3 pt-2 text-xs text-muted-foreground">
            <CircleHelp className="size-3.5 shrink-0 text-warning-fg" aria-hidden />
            <span>{NO_ONE_MENTIONED}. Mention someone with @ so the question reaches them.</span>
          </p>
        )}
      </div>
      {listOpen && (
        <ul id={listId} role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-(--z-layer) mb-1 max-h-[min(calc(var(--spacing)*70),45vh)] w-80 max-w-full overflow-y-auto rounded-lg bg-popover p-1 shadow-float">
          {[
            { key: 'people', title: 'People', rows: found.people, first: 0 },
            { key: 'agents', title: 'Agents', rows: found.agents, first: found.people.length },
          ].map(
            (section) =>
              section.rows.length > 0 && (
                <li key={section.key} role="presentation">
                  <ul role="group" aria-labelledby={`${listId}-${section.key}`}>
                    <li role="presentation" id={`${listId}-${section.key}`} className="flex h-7 items-center px-2 type-label">
                      {section.title}
                    </li>
                    {section.rows.map((c, j) => {
                      const i = section.first + j;
                      const agent = c.kind === 'agent';
                      const run = agent ? availability?.find((a) => a.agentId === c.id) : undefined;
                      const reason = run?.access.reason;
                      const device = agent ? (run?.device ?? agentDevice(c.name)) : undefined;
                      const note = reason ? `No run: ${reason}` : run && !run.runner ? 'No runner connected: it sees this when it next checks in' : device ? `on ${device}` : undefined;
                      return (
                        <li
                          key={c.id}
                          id={optionId(i)}
                          role="option"
                          aria-selected={i === active}
                          onPointerDown={(e) => { e.preventDefault(); pick(c); }}
                          onPointerEnter={() => setActive(i)}
                          tabIndex={-1}
                          onKeyDown={(e) => { if ((e.key === 'Enter' && !composing(e)) || e.key === ' ') { e.preventDefault(); pick(c); } }}
                          className={cn('flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 text-sm select-none', i === active && 'bg-fill-selected')}
                        >
                          <Avatar name={c.name} url={c.avatarUrl} agent={agent} size="sm" />
                          <span className="min-w-0 truncate text-foreground">{agent ? agentOwnName(c.name) : c.name}</span>
                          {note && <span className={cn('min-w-0 flex-1 truncate text-xs', i === active ? 'text-muted-foreground' : 'text-subtle-foreground')}>{note}</span>}
                        </li>
                      );
                    })}
                  </ul>
                </li>
              ),
          )}
        </ul>
      )}
      {unsent.length > 0 && (
        <ul aria-label="Messages not sent" className={cn('mx-2 mt-2 space-y-1', !onCancel && 'absolute right-0 bottom-full left-0 mb-2')}>
          {unsent.map((s, i) => (
            <li key={i} className="flex items-center gap-2 rounded-md bg-warning-bg px-2 py-1 text-xs text-foreground">
              <span className="min-w-0 flex-1 truncate">Not sent: {s.text}</span>
              <Hint label={text.trim() ? 'Clear the box to restore this message' : null}>
                <Button
                  type="button"
                  size="xs"
                  variant="ghost"
                  disabled={!!text.trim()}
                  onClick={() => {
                    restore(s);
                    setUnsent((list) => list.filter((_, j) => j !== i));
                  }}
                >
                  Restore
                </Button>
              </Hint>
              <Button type="button" size="xs" variant="ghost" onClick={() => setUnsent((list) => list.filter((_, j) => j !== i))}>
                Discard
              </Button>
            </li>
          ))}
        </ul>
      )}
      <Textarea
        variant="bare"
        ref={area}
        value={text}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={fileDrop.onPaste}
        placeholder={readOnly ? 'You can read this channel but not post in it' : placeholder}
        disabled={disabled}
        rows={1}
        aria-label={label ?? placeholder}
        aria-autocomplete="list"
        aria-controls={listOpen ? listId : undefined}
        aria-activedescendant={listOpen ? optionId(active) : undefined}
        className={cn(
          'max-h-60 min-w-0 px-3 py-3 max-md:py-2.5',
          onCancel ? 'w-full pb-1' : 'flex-1',
          compact && 'py-2',
        )}
      />
      {onCancel ? (
        <div className="flex items-center justify-end gap-1 px-2 pb-2">
          <span className="mr-auto px-1 text-xs text-subtle-foreground select-none max-md:hidden">Esc to cancel</span>
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          {sendButton}
        </div>
      ) : (
        <div className="flex shrink-0 items-center gap-1 self-end p-2 max-md:p-0">
          <AttachButton uploads={uploads} disabled={disabled} size="icon-sm" className="touch-face text-faint-foreground" />
          {allowQuestion && (
            <Hint label={question ? 'This question goes to the inbox of whoever you mention' : 'Ask a question that needs an answer'}>
              <Button
                type="button"
                variant="ghost"
                size={question ? 'sm' : 'icon-sm'}
                className={cn('touch-face', question ? 'bg-fill-selected text-foreground' : 'text-faint-foreground')}
                aria-pressed={question}
                aria-label={question ? undefined : 'Ask'}
                onClick={() => setQuestion((q) => !q)}
                disabled={disabled}
              >
                <CircleHelp />
                {question && <span>Needs reply</span>}
              </Button>
            </Hint>
          )}
          {sendButton}
        </div>
      )}
      {asking && (
        <RunConfirm
          key={asking.n}
          open={asking.open}
          agents={asking.agents}
          confirmLabel={onCancel ? 'Save' : 'Send'}
          onBack={() => {
            setAsking((a) => a && { ...a, open: false });
            requestAnimationFrame(() => area.current?.focus());
          }}
          onConfirm={(dontAsk) => {
            skipAgents(dontAsk);
            setAsking((a) => a && { ...a, open: false });
            void deliver();
          }}
        />
      )}
    </div>
  );
});
