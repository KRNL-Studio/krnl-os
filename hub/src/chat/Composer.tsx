import { forwardRef, useEffect, useId, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { toast } from 'sonner';
import { OFFLINE, useServerReason } from '@/components/serverAction';
import { ConvexError } from 'convex/values';
import { flushSync } from 'react-dom';
import { ArrowUp, Check, CircleHelp } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Textarea } from '@/components/ui/textarea';
import { Hint } from '@/components/Hint';
import { Avatar } from '@/shell/Avatar';
import { cn } from '@/lib/utils';
import { errorText } from '@/lib/errors';
import { SIZED } from '@/lib/fieldSizing';
import { useMentionables } from './mentionables';
import { useNoRun, useRunAvailability } from '@/agents/useRunAvailability';
import { encodeMentions, mentionedIds, shiftMentions, type Mention } from './mentionText';
import { alreadySent, canFollowSends, failedChatDraft, holdSend, landedChatDraft, parseChatDraft, readChatDraft, sendIdFor, sendOver, settled, writeChatDraft, type Aside, type ChatDraft, type Mine, type Unsent } from './drafts';
import { NO_ONE_MENTIONED } from './feedItems';
import { agentDevice, matchMentions, menuName, type Candidate } from './mentionPicker';
import { agentsToConfirm } from './confirmAgents';
import { useRunConfirm } from './useRunConfirm';
import { AnswerLine } from './AnswerLine';
import { plainReply, type ThreadAnswers } from './useThreadAnswers';
import type { SendTo } from './send';
import { aiName } from '@/lib/aiName';
import { composing } from '@/lib/keys';
import '@/theme/reading.css';
import './chat.css';
import type { UploadTarget } from '@/knowledge/attachments';
import { AttachButton, UploadTray } from '@/attachments/AttachUI';
import { useAttachLimits, useFileDrop, useUploads } from '@/attachments/useUploads';
import type { FileArg } from '@/attachments/files';

export type ComposerHandle = { focus: () => void; setText: (s: string) => void };

/** What people call it: an AI by its own name, never by its device's. */
const calledBy = (c: Candidate) => (c.kind === 'agent' ? aiName(c.name) : c.name);

/** What a chat box holds: its text, and the messages set aside (shown) or another tab is sending (not shown). */
type Box = Unsent & { retryId?: string; unsent: Aside[]; away: Aside[] };

/** The draft a box would keep, as text: what it shows, what it is sending, and what other tabs are sending. */
const asKept = (b: Box, flying: Aside[]) =>
  JSON.stringify({ text: b.text, question: b.question, mentions: b.mentions, retryId: b.retryId, unsent: [...b.unsent, ...flying, ...b.away] });

export const Composer = forwardRef<
  ComposerHandle,
  {
    placeholder: string;
    onSend: (body: string, opts: { needsReply: boolean; files: FileArg[]; sendId?: string; to?: SendTo }) => Promise<unknown>;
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
     *  box of a channel, a thread or a comment; an edit box keeps none. Read when the box opens, and again when another
     *  tab changes it while this box holds nothing of its own that is not kept yet. */
    draft?: string;
    /** The feed the box posts to, once it has loaded: the server's time of its newest message, and my messages in it.
     *  A message set aside that it shows as sent (a reload or another tab sent it after all) is dropped. */
    feed?: { newest: number; mine: Mine[] };
    /** In a thread an AI has spoken in: who a plain reply goes to (useThreadAnswers.ts). */
    answers?: ThreadAnswers;
  }
>(function Composer({ placeholder, onSend, disabled: readOnly, pending, onArrowUpEmpty, allowQuestion = true, initial, onCancel, compact, projectId, label, action, noRuns, attach, draft, feed, answers }, ref) {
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
  // Retrying the same message keeps its id. Changing the text, question or uploads starts a new send.
  const fileKey = uploads.ready.map((f) => f.storageId).join(' ');
  const [retry, setRetry] = useState(() => kept?.retryId ? { id: kept.retryId, files: '' } : undefined);
  const retryId = retry?.files === fileKey ? retry.id : undefined;
  const [query, setQuery] = useState<{ start: number; q: string } | null>(null);
  const [active, setActive] = useState(0);
  // Whether this browser can tell a message still sending from one whose tab went (Web Locks, drafts.ts).
  const [follows] = useState(canFollowSends);
  // Messages set aside and shown as "Not sent". Without Web Locks, one that was on its way when this box opened is
  // shown too: nothing can tell here whether it reached the server, until the feed shows it.
  const [unsent, setUnsent] = useState<Aside[]>(() => (kept?.unsent ?? []).filter((u) => !(follows && u.sending)).map(settled));
  // Messages another box is sending from this draft: kept in it, and shown as still sending where Web Locks can tell.
  const [away, setAway] = useState<Aside[]>(() => (follows ? (kept?.unsent ?? []).filter((u) => u.sending) : []));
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
  const [savingEdit, setSavingEdit] = useState(false);
  const [editError, setEditError] = useState('');
  const area = useRef<HTMLTextAreaElement>(null);
  // The text as last rendered, for a send that fails after the box has been reused.
  const latest = useRef(text);
  useEffect(() => {
    latest.current = text;
  });

  // Messages on their way from this box. They stay in the kept draft, set aside, until they land: a reload, or a box
  // that closes before a send fails, does not lose them.
  const flying = useRef<Aside[]>([]);
  // Sends from this box that have landed, so a late word from another tab does not bring one back.
  const landed = useRef(new Set<string>());
  const box: Box = { text, question, mentions: mentionList, retryId, unsent, away };
  // The box as last rendered, for the storage event and for a send that ends.
  const current = useRef(box);
  useEffect(() => {
    current.current = box;
  });
  // The draft this box last read or wrote, as text. Opening the box writes nothing: only a change does, so opening a
  // channel does not restart the draft's 30 days.
  const [opened] = useState(() => asKept(box, []));
  const keptAs = useRef(opened);
  // Keep the box on this device as it changes. A send that fails puts the text back (or aside), and so back into it.
  useEffect(() => {
    if (!draft) return;
    const next = asKept(box, flying.current);
    if (next === keptAs.current) return;
    keptAs.current = next;
    writeChatDraft(draft, JSON.parse(next) as Omit<ChatDraft, 'savedAt'>);
  });

  // Another tab changed this draft. This box takes it while it holds nothing of its own that is not kept yet: what the
  // person typed here is never replaced.
  useEffect(() => {
    if (!draft) return;
    const onStorage = (e: StorageEvent) => {
      if (e.key !== draft && e.key !== null) return;
      if (asKept(current.current, flying.current) !== keptAs.current) return;
      const d = e.key === null ? null : parseChatDraft(e.newValue);
      const mine = new Set(flying.current.map((f) => f.id));
      const theirs = (d?.unsent ?? []).filter((u) => !mine.has(u.id) && !landed.current.has(u.id));
      const next = {
        text: d?.text ?? '',
        question: d?.question ?? false,
        mentions: d?.mentions ?? [],
        retryId: d?.retryId,
        unsent: theirs.filter((u) => !u.sending),
        away: theirs.filter((u) => u.sending),
      };
      keptAs.current = asKept(next, flying.current);
      setText(next.text);
      setRetry(next.retryId ? { id: next.retryId, files: '' } : undefined);
      setQuestion(next.question);
      mentions.current = next.mentions;
      setMentionList(next.mentions);
      setUnsent(next.unsent);
      setAway(next.away);
      setQuery(null);
    };
    window.addEventListener('storage', onStorage);
    return () => window.removeEventListener('storage', onStorage);
  }, [draft]);

  // A message another box is sending is followed by its lock. Once that send is over the draft says how it went: gone,
  // it landed; still there, it failed or its tab went first, so it shows as not sent.
  const awayIds = away.map((a) => a.id).join(' ');
  useEffect(() => {
    if (!draft || !awayIds) return;
    const stop = new AbortController();
    for (const id of awayIds.split(' ')) {
      void sendOver(id, stop.signal).then((over) => {
        if (!over) return;
        const left = readChatDraft(draft)?.unsent.find((u) => u.id === id);
        setAway((list) => list.filter((u) => u.id !== id));
        if (left) setUnsent((list) => (list.some((u) => u.id === id) ? list : [...list, settled(left)]));
      });
    }
    return () => stop.abort();
  }, [draft, awayIds]);

  // A message set aside that the feed shows as sent after all is let go. Checked again whenever one is set aside, not
  // only when the feed changes: a send whose tab went can be set aside just after the feed has shown it.
  useEffect(() => {
    if (!feed) return;
    const gone = (a: Aside) => alreadySent(a, feed.mine, (u) => encodeMentions(u.text, u.mentions).trim());
    if (unsent.some(gone)) setUnsent((list) => list.filter((u) => !gone(u)));
    if (away.some(gone)) setAway((list) => list.filter((u) => !gone(u)));
  }, [feed, unsent, away]);

  // Sized to its text, again when "Needs reply" takes room beside it and the same text wraps onto another line.
  useLayoutEffect(() => {
    const el = area.current;
    if (!el || SIZED) return;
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
      setRetry(undefined);
      remember([]);
      setText(s);
    },
  }));

  // People first, then agents in their own section. One list, so arrow keys walk through both.
  const found = useMemo(() => (query ? matchMentions(people, query.q) : { people: [], agents: [] }), [people, query]);
  const matches = useMemo(() => [...found.people, ...found.agents], [found]);

  const onChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    const value = e.target.value;
    setRetry(undefined);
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
    setRetry(undefined);
    const caret = area.current?.selectionStart ?? text.length;
    const name = calledBy(c);
    const next = text.slice(0, query.start) + '@' + name + ' ' + text.slice(caret);
    const start = query.start;
    // Drawn now, so the caret is after the name before the next key comes.
    flushSync(() => {
      remember([...shiftMentions(mentions.current, text, next), { id: c.id, name, start, end: start + name.length + 1 }]);
      setText(next);
      setQuery(null);
    });
    const pos = start + name.length + 2;
    area.current?.focus();
    area.current?.setSelectionRange(pos, pos);
  };

  const confirm = useRunConfirm({
    answers,
    confirmLabel: onCancel ? 'Save' : 'Send',
    onBack: () => requestAnimationFrame(() => area.current?.focus()),
  });

  /** Whom the message goes to besides those it names. A reply that names nobody goes to the AI the line above it says. An
   *  edit starts a run only of an AI it newly names (the server does the same). */
  const goesTo = (body: string): SendTo =>
    mentionedIds(body).length
      ? {
          peopleOnly: answers?.off,
          names: Object.fromEntries(mentions.current.map((m) => [m.id, m.name])),
          starts: noRuns ? [] : agentsToConfirm(body, people, { already: new Set(initial?.mentions.map((m) => m.id)), unavailable: noRun }),
        }
      : plainReply(answers);

  /** Send what is in the box, asking first if it would start a run of an agent. */
  const reason = useServerReason();
  const send = () => {
    if (reason) {
      toast.error(reason === OFFLINE ? 'You are offline. Your message is still in the box.' : reason);
      return;
    }
    const body = encodeMentions(text, mentions.current).trim();
    // While it asks, an Enter that reaches the box before the question takes focus does not ask again.
    if ((!body && !uploads.ready.length) || confirm.asking || !filesSettled || savingEdit) return;
    const to = goesTo(body);
    confirm.ask(to.starts ?? [], () => void deliver(to));
  };

  const deliver = async (to: SendTo) => {
    const body = encodeMentions(text, mentions.current).trim();
    const files = uploads.ready;
    if ((!body && !files.length) || !filesSettled || sendingFiles) return;
    // An edit has just one version to save. Keep its words and mentions in place until the row closes.
    if (initial) {
      setSavingEdit(true);
      setEditError('');
      try {
        await onSend(body, { needsReply: false, files });
      } catch (error) {
        setEditError(error instanceof ConvexError ? errorText(error) : 'Could not save changes.');
        area.current?.focus();
      } finally {
        setSavingEdit(false);
      }
      return;
    }
    // Clear at once so the next message can be typed; put it back if sending fails. Files stay in the box
    // until the message carrying them has landed.
    const sent: Aside = { id: sendIdFor(retryId), text, question, mentions: mentions.current, ...(feed ? { after: feed.newest } : {}), sending: true };
    if (body) flying.current = [...flying.current, sent];
    // Held while the send runs, so another box can tell it is still on its way.
    let over = () => {};
    if (draft && body) holdSend(sent.id, new Promise<void>((resolve) => (over = resolve)));
    setText('');
    setRetry(undefined);
    setQuestion(false);
    remember([]);
    if (area.current && !SIZED) area.current.style.height = 'auto';
    if (files.length) setSendingFiles(true);
    try {
      await onSend(body, { needsReply: sent.question, files, sendId: sent.id, to });
      if (files.length) uploads.clear();
      if (body) landed.current.add(sent.id);
      settle(sent, () => draft && landedChatDraft(draft, sent.id));
    } catch {
      // Marked as not on its way in the kept draft too: a box that has closed cannot take it back, and another tab
      // then shows it as not sent.
      settle(sent, () => draft && failedChatDraft(draft, sent.id));
      if (!latest.current.trim()) restore(sent, fileKey);
      else if (body) setUnsent((list) => [...list, settled(sent)]);
    } finally {
      if (files.length) setSendingFiles(false);
      over();
    }
  };

  /** A send from this box is over: it leaves the kept draft by its id, whatever other tabs have written there since.
   *  What this box last kept moves on with it, so the box still takes other tabs' changes. */
  const settle = (sent: Aside, inDraft: () => unknown) => {
    if (!flying.current.includes(sent)) return;
    const clean = asKept(current.current, flying.current) === keptAs.current;
    flying.current = flying.current.filter((x) => x !== sent);
    inDraft();
    if (clean) keptAs.current = asKept(current.current, flying.current);
  };

  /** Put a failed send back in the box. */
  const restore = (s: Aside, files = '') => {
    setRetry({ id: s.id, files });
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
      send();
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

  const large = !!attach && !onCancel && !compact;
  const filled = !!text.trim() || uploads.ready.length > 0;
  // A question goes to whoever it mentions. With nobody mentioned it reaches no one: say so before it is sent.
  const named = answers || question ? mentionedIds(encodeMentions(text, mentionList)) : [];
  const unasked = allowQuestion && !onCancel && question && filled && !named.length;
  const sendButton = (
    <Hint label={reason || onCancel ? null : uploads.busy ? 'Wait for the files to upload' : uploads.failed ? 'Remove the files that did not upload first' : 'Send'}>
      <Button
        type="button"
        variant={large || onCancel || filled ? 'primary' : 'ghost'}
        size={onCancel ? 'sm' : 'icon-sm'}
        requiresServer
        data-blocked={reason ? '' : undefined}
        className="composer-send"
        aria-label={editError ? 'Try again' : action ?? (onCancel ? 'Save changes' : 'Send')}
        onClick={send}
        disabled={disabled || !filled || !filesSettled || sendingFiles || savingEdit}
      >
        {onCancel ? <><Check /> {editError ? 'Try again' : action ?? 'Save'}</> : <ArrowUp />}
      </Button>
    </Hint>
  );

  return (
    <div
      data-composer
      data-large={large || undefined}
      data-empty={(!filled && !disabled) || undefined}
      data-field-frame
      // Send is at the right end, where toasts sit: they rise above the box (src/shell/toastRoom.ts).
      data-toast-clear
      className={cn('composer', !onCancel && 'flex flex-wrap items-end')}
      onDragOver={fileDrop.onDragOver}
      onDragLeave={fileDrop.onDragLeave}
      onDrop={fileDrop.onDrop}
      // The whole box is the field: a press beside the words, or on Send with nothing written, puts the caret in it.
      onClick={(e) => {
        if (!(e.target as Element).closest('button, a, input, textarea, li')) area.current?.focus();
      }}
    >
      {fileDrop.over && (
        <span className="composer-drop">Drop to attach</span>
      )}
      <UploadTray uploads={uploads} className="w-full px-2 pt-2" />
      {/* Always there, so a screen reader hears the warning when it appears. */}
      <div role="status" className="w-full">
        {unasked && (
          <p data-unasked className="flex items-start gap-1.5 px-3 pt-2 text-xs text-muted-foreground">
            <CircleHelp className="mt-px size-3.5 shrink-0 text-warning-fg" aria-hidden />
            <span>{NO_ONE_MENTIONED}. Mention someone with @ so the question reaches them.</span>
          </p>
        )}
      </div>
      {answers && <AnswerLine answers={answers} named={people.filter((c) => named.includes(c.id))} disabled={disabled} />}
      {listOpen && (
        <ul id={listId} role="listbox" aria-label="Mention someone" className="absolute bottom-full left-0 z-(--z-layer) mb-1 max-h-[min(calc(var(--spacing)*70),45vh)] w-80 max-w-full overflow-y-auto rounded-lg bg-popover p-1 shadow-float">
          {[
            { key: 'people', title: 'People', rows: found.people, first: 0 },
            { key: 'agents', title: 'AIs', rows: found.agents, first: found.people.length },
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
                      const note = run?.access.canRequest ? reason : reason ? `No run: ${reason}` : run && !run.runner ? 'No runner connected: it sees this when it next checks in' : device ? `on ${device}` : undefined;
                      return (
                        <li
                          key={c.id}
                          id={optionId(i)}
                          role="option"
                          data-slot="mention-option"
                          aria-selected={i === active}
                          onPointerDown={(e) => { e.preventDefault(); pick(c); }}
                          onPointerEnter={() => setActive(i)}
                          tabIndex={-1}
                          onKeyDown={(e) => { if ((e.key === 'Enter' && !composing(e)) || e.key === ' ') { e.preventDefault(); pick(c); } }}
                          className="flex min-h-7 cursor-default items-center gap-2 rounded-md px-2 py-1 text-sm select-none"
                        >
                          <Avatar name={c.name} url={c.avatarUrl} agent={agent} size="sm" />
                          <span className="min-w-0 truncate text-foreground">{menuName(c)}</span>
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
      {(unsent.length > 0 || (follows && away.length > 0)) && (
        <div className={cn('mx-2 mt-2 space-y-1', !onCancel && 'absolute right-0 bottom-full left-0 mb-2')}>
          {follows && away.length > 0 && (
            <ul aria-label="Messages still sending" className="space-y-1">
              {away.map((s) => (
                <li key={s.id} className="flex items-center gap-2 rounded-md bg-muted px-2 py-1 text-xs text-muted-foreground">
                  <span className="min-w-0 flex-1 truncate">Still sending: {s.text}</span>
                </li>
              ))}
            </ul>
          )}
          {unsent.length > 0 && (
            <ul aria-label="Messages not sent" className="space-y-1">
              {unsent.map((s) => (
                <li key={s.id} className="flex items-center gap-2 rounded-md bg-warning-bg px-2 py-1 text-xs text-foreground">
                  <span className="min-w-0 flex-1 truncate">Not sent: {s.text}</span>
                  <Hint label={text.trim() ? 'Clear the box to restore this message' : null}>
                    <Button
                      type="button"
                      size="xs"
                      variant="ghost"
                      disabled={!!text.trim()}
                      onClick={() => {
                        restore(s);
                        setUnsent((list) => list.filter((u) => u.id !== s.id));
                      }}
                    >
                      Restore
                    </Button>
                  </Hint>
                  <Button type="button" size="xs" variant="ghost" onClick={() => setUnsent((list) => list.filter((u) => u.id !== s.id))}>
                    Discard
                  </Button>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
      <Textarea
        variant="bare"
        // Written down as it is typed (drafts.ts), so the page can sleep with it.
        data-kept={draft ? '' : undefined}
        ref={area}
        value={text}
        onChange={onChange}
        onKeyDown={onKeyDown}
        onPaste={fileDrop.onPaste}
        placeholder={readOnly ? 'You can read this channel but not post in it' : placeholder}
        disabled={disabled}
        readOnly={savingEdit}
        rows={1}
        aria-label={label ?? placeholder}
        aria-autocomplete="list"
        aria-controls={listOpen ? listId : undefined}
        aria-activedescendant={listOpen ? optionId(active) : undefined}
        className="composer-text"
      />
      {onCancel ? (
        <div className="flex items-center justify-end gap-1 px-2 pb-2">
          {editError ? (
            <span role="alert" className="mr-auto px-1 text-xs text-danger-fg">{editError}</span>
          ) : (
            <span className="mr-auto px-1 text-xs text-subtle-foreground select-none max-md:hidden">Esc to cancel</span>
          )}
          <Button type="button" size="sm" variant="ghost" onClick={onCancel}>Cancel</Button>
          {sendButton}
        </div>
      ) : (
        <div className="composer-tools">
          <AttachButton
            uploads={uploads}
            disabled={disabled}
            label={attach && 'issueId' in attach ? 'Attach files to comment' : undefined}
            size="icon-sm"
            className="text-muted-foreground"
          />
          {allowQuestion && (
            <Hint label={question ? 'This question goes to the inbox of whoever you mention' : 'Ask a question that needs an answer'}>
              <Button
                type="button"
                variant="ghost"
                size={question ? 'sm' : 'icon-sm'}
                className={question ? 'bg-fill-pressed text-foreground' : 'text-muted-foreground'}
                aria-pressed={question}
                aria-label={question ? undefined : 'Ask'}
                onClick={() => {
                  setRetry(undefined);
                  setQuestion((q) => !q);
                }}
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
      {confirm.dialog}
    </div>
  );
});
