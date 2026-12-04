import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useQuery } from 'convex/react';
import { ArrowUp, Check, CircleHelp } from 'lucide-react';
import { api } from '../../convex/_generated/api';
import { Button } from '@/components/ui/button';
import { Avatar } from '@/shell/Avatar';
import { useWorkspace } from '@/shell/workspace';
import { cn } from '@/lib/utils';
import { isFormCandidate } from '@/lib/members';
import { useNoRun, useRunAvailability } from '@/agents/useRunAvailability';
import { encodeMentions, shiftMentions, type Mention } from './mentionText';
import { agentDevice, agentOwnName, matchMentions, type Candidate } from './mentionPicker';
import { agentsToConfirm, skipAgents, skippedAgents } from './confirmAgents';
import { RunConfirm } from './RunConfirm';
import { composing } from '@/lib/keys';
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

/** A send that failed while the box already holds another draft: kept aside, not merged into it. */
type Unsent = { text: string; question: boolean; mentions: Mention[] };

export const Composer = forwardRef<
  ComposerHandle,
  {
    placeholder: string;
    onSend: (body: string, opts: { needsReply: boolean; files: FileArg[] }) => Promise<unknown>;
    disabled?: boolean;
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
  }
>(function Composer({ placeholder, onSend, disabled, onArrowUpEmpty, allowQuestion = true, initial, onCancel, compact, projectId, label, action, noRuns, attach }, ref) {
  const limits = useAttachLimits();
  const uploads = useUploads(attach ?? null, attach ? limits : null);
  const fileDrop = useFileDrop(uploads, disabled);
  const people = useMentionables();
  const availability = useRunAvailability();
  const noRun = useNoRun(projectId);
  const [text, setText] = useState(initial?.text ?? '');
  const [question, setQuestion] = useState(false);
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  const [unsent, setUnsent] = useState<Unsent[]>([]);
  // Agents this message would start a run of, while the person is asked. `n` makes each ask a fresh dialog.
  const [asking, setAsking] = useState<{ agents: Candidate[]; open: boolean; n: number } | null>(null);
  const mentions = useRef<Mention[]>(initial?.mentions ?? []);
  // A message waits for its files: none still uploading, none that failed and is still in the box.
  const filesSettled = !uploads.busy && !uploads.failed;
  const [sendingFiles, setSendingFiles] = useState(false);
  const area = useRef<HTMLTextAreaElement>(null);
  // The text as last rendered, for a send that fails after the box has been reused.
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  });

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
    setText: (s: string) => {
      mentions.current = [];
      setText(s);
    },
  }));

  // People first, then agents in their own section. One list, so arrow keys walk through both.
  const found = useMemo(() => (query ? matchMentions(people, query.q) : { people: [], agents: [] }), [people, query]);
  const matches = useMemo(() => [...found.people, ...found.agents], [found]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    mentions.current = shiftMentions(mentions.current, text, value);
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
    mentions.current = [...shiftMentions(mentions.current, text, next), { id: c.id, name: c.name, start, end: start + c.name.length + 1 }];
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
    setText('');
    setQuestion(false);
    mentions.current = [];
    if (area.current) area.current.style.height = 'auto';
    if (files.length) setSendingFiles(true);
    try {
      await onSend(body, { needsReply: sent.question, files });
      if (files.length) uploads.clear();
    } catch {
      if (!body) return;
      if (!latest.current.trim()) restore(sent);
      else setUnsent((list) => [...list, sent]);
    } finally {
      if (files.length) setSendingFiles(false);
    }
  };

  /** Put a failed send back in the box. */
  const restore = (s: Unsent) => {
    setText(s.text);
    setQuestion(s.question);
    mentions.current = s.mentions;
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

  return (
    <div
      className={cn('relative rounded-xl bg-card shadow-raised transition-shadow focus-within:ring-2 focus-within:ring-ring', compact && 'rounded-md', !onCancel && 'max-md:flex max-md:flex-wrap max-md:items-end max-md:rounded-[22px] max-md:p-1', fileDrop.over && 'ring-2 ring-primary')}
      onDragOver={fileDrop.onDragOver}
      onDragLeave={fileDrop.onDragLeave}
      onDrop={fileDrop.onDrop}
    >
      {fileDrop.over && (
        <span className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-[inherit] bg-card/90 text-sm font-medium">
          Drop to attach
        </span>
      )}
      <UploadTray uploads={uploads} className="w-full px-2 pt-2 max-md:order-first" />
      {query && matches.length > 0 && (
        <ul id={listId} role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-20 mb-1 max-h-[min(280px,45vh)] w-72 max-w-full overflow-y-auto rounded-xl bg-popover p-1 shadow-float">
          {[
            { key: 'people', title: 'People', rows: found.people, first: 0 },
            { key: 'agents', title: 'Agents', rows: found.agents, first: found.people.length },
          ].map(
            (section) =>
              section.rows.length > 0 && (
                <li key={section.key} role="presentation">
                  <ul role="group" aria-labelledby={`${listId}-${section.key}`}>
                    <li role="presentation" id={`${listId}-${section.key}`} className="px-2 pt-1.5 pb-0.5 text-xs text-muted-foreground">
                      {section.title}
                    </li>
                    {section.rows.map((c, j) => {
                      const i = section.first + j;
                      const agent = c.kind === 'agent';
                      const run = agent ? availability?.find((a) => a.agentId === c.id) : undefined;
                      const reason = run?.access.reason;
                      const device = agent ? (run?.device ?? agentDevice(c.name)) : undefined;
                      return (
                        <li
                          key={c.id}
                          role="option"
                          aria-selected={i === active}
                          onPointerDown={(e) => { e.preventDefault(); pick(c); }}
                          tabIndex={0}
                          onKeyDown={(e) => { if ((e.key === 'Enter' && !composing(e)) || e.key === ' ') { e.preventDefault(); pick(c); } }}
                          className={cn('flex cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-base', i === active && 'bg-muted')}
                        >
                          <Avatar name={c.name} url={c.avatarUrl} agent={agent} size={20} />
                          <span className="min-w-0 flex-1">
                            <span className="block truncate">{agent ? agentOwnName(c.name) : c.name}</span>
                            {device && <span className="block truncate text-xs text-muted-foreground">on {device}</span>}
                            {reason && <span className="block text-xs text-muted-foreground">Run unavailable: {reason} You can still mention this agent.</span>}
                            {run && !run.runner && !reason && <span className="block text-xs text-muted-foreground">No runner connected, so no run starts: it sees this when it next checks in.</span>}
                          </span>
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
        <ul aria-label="Messages not sent" className="mx-2 mt-2 space-y-1">
          {unsent.map((s, i) => (
            <li key={i} className="flex items-center gap-2 rounded-md bg-warning-bg px-2 py-1 text-xs">
              <span className="min-w-0 flex-1 truncate">Not sent: {s.text}</span>
              <Button
                type="button"
                size="xs"
                variant="ghost"
                disabled={!!text.trim()}
                title={text.trim() ? 'Clear the box to restore this message' : undefined}
                onClick={() => {
                  restore(s);
                  setUnsent((list) => list.filter((_, j) => j !== i));
                }}
              >
                Restore
              </Button>
              <Button type="button" size="xs" variant="ghost" onClick={() => setUnsent((list) => list.filter((_, j) => j !== i))}>
                Discard
              </Button>
            </li>
          ))}
        </ul>
      )}
      <textarea
        ref={area}
        value={text}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={fileDrop.onPaste}
        placeholder={disabled ? 'You can read this channel but not post in it' : placeholder}
        disabled={disabled}
        rows={1}
        aria-label={label ?? placeholder}
        aria-autocomplete="list"
        aria-controls={query ? listId : undefined}
        className={cn('block max-h-60 w-full resize-none bg-transparent px-3 pt-2.5 pb-1 text-base outline-none placeholder:text-muted-foreground disabled:cursor-not-allowed', !onCancel && 'max-md:min-h-11 max-md:min-w-0 max-md:flex-1 max-md:px-2 max-md:py-[11px] max-md:leading-[22px]')}
      />
      <div className={cn('flex items-center gap-1 px-2 pb-1.5', !onCancel && 'max-md:contents')}>
        <AttachButton
          uploads={uploads}
          disabled={disabled}
          className="text-muted-foreground max-md:order-first max-md:size-11 max-md:rounded-full max-md:p-0 [&_svg]:max-md:size-5"
        />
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
            <CircleHelp className="size-3 max-md:size-5" /> <span className={cn(!question && 'max-md:sr-only')}>{question ? 'Needs reply' : 'Ask'}</span>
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
          className={cn('composer-send group/send ml-auto md:ml-0', onCancel && 'max-md:border-y-4 max-md:px-3 max-md:shadow-none', !onCancel && 'max-md:order-last max-md:size-11 max-md:rounded-full max-md:bg-transparent max-md:bg-none max-md:p-0 max-md:shadow-none max-md:hover:bg-transparent max-md:disabled:bg-transparent')}
          size={onCancel ? 'sm' : 'icon-sm'}
          aria-label={action ?? (onCancel ? 'Save changes' : 'Send')}
          onClick={() => void send()}
          disabled={disabled || (!text.trim() && !uploads.ready.length) || !filesSettled || sendingFiles}
          title={uploads.busy ? 'Wait for the files to upload' : uploads.failed ? 'Remove the files that did not upload first' : undefined}
        >
          {onCancel ? (
            <><Check /> {action ?? 'Save'}</>
          ) : (
            <span className="contents max-md:grid max-md:size-9 max-md:place-items-center max-md:rounded-full max-md:bg-primary-fill max-md:text-primary-foreground max-md:transition-colors max-md:group-disabled/send:bg-muted max-md:group-disabled/send:text-muted-foreground max-md:group-disabled/send:shadow-none">
              <ArrowUp className="max-md:size-[18px]" />
            </span>
          )}
        </Button>
      </div>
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
