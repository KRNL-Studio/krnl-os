import { PageBar } from '@/components/PageBar';
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { useConnectedAIs } from '@/agents/useConnectedAIs';
import { SummonDialog } from '@/agents/SummonDialog';
import { useAction, useConvex, useMutation, useQuery } from 'convex/react';
import { ConvexError } from 'convex/values';
import { useNavigate, useParams, useSearchParams } from 'react-router';
import { Archive, Ellipsis, FileDown, ImageDown, LayoutTemplate, MessageSquare, Play } from 'lucide-react';
import { toast } from 'sonner';
import { api } from '../../shared/api';
import type { Id } from '../../shared/api';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Empty } from '@/components/ui/empty';
import { Hint } from '@/components/Hint';
import { DropdownMenu, DropdownMenuTrigger } from '@/components/ui/dropdown-menu';
import { MenuPopup, type MenuItemSpec } from '@/components/ui/context-menu';
import { NotFound } from '@/shell/NotFound';
import { useLocality } from '@/shell/locality';
import { Avatar } from '@/shell/Avatar';
import { homeCrumb } from '@/shell/crumbs';
import { useTabName } from '@/shell/tabName';
import { useWorkspace } from '@/shell/workspace';
import { useMentionables } from '@/chat/mentionables';
import { errorText } from '@/lib/errors';
import { saveProblem, toastSaved } from '@/lib/saveDownload';
import { looksLikeId } from '@/lib/ids';
import { cn } from '@/lib/utils';
import { useIsMobile } from '@/hooks/use-mobile';
import { nextWindow } from '@/boards/opsWindow';
import { outboxFor, toQueued, type QueuedOp } from '@/boards/outbox';
import { homeMediaLinks } from '@/homes/links';
import { canvasFonts } from '@/boards/canvasLook';
import { BoardPreview } from '@/boards/BoardPreview';
import { composing } from '@/lib/keys';
import { boardKey } from '@/boards/boardKeys';
import type { ExportCanvas, ExportFormat, ExportWhich } from '@/boards/boardExport';
import { BOARD_TEMPLATES } from '@/boards/templates';
import { BoardComments } from '@/boards/BoardComments';
import { useBoardPresence, type BoardActivity, type BoardPerson } from '@/boards/useBoardPresence';
import { boardRename, emptyBoardLine } from '@/boards/listModel';
import './boards.css';

type Msg = {
  atlas: 1;
  type: 'call' | 'tell';
  id?: number;
  method?: string;
  name?: string;
  params?: Record<string, unknown>;
  value?: unknown;
};

type Snapshot = { board: string; at: number; pending: number };
type CanvasWindow = Window & {
  Atlas?: { settleRun?: () => void; cardName?: (id: string) => string | null } & Partial<ExportCanvas>;
  Store?: { takeUnsent?: () => unknown[] };
};

/** Browser storage for the queue, or nothing when storage is blocked. */
function queueStorage(): Storage | null {
  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

async function sha256Hex(bytes: Uint8Array) {
  const d = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes as BufferSource));
  return [...d].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** Each board gets a fresh page: its bookkeeping must not leak into the next. */
export function BoardRoute() {
  const { boardId } = useParams();
  // A link whose id has no board's shape is Not found at once, with no call (spec 3.18).
  if (!looksLikeId(boardId)) return <BoardNotFound />;
  return <BoardPage key={boardId} />;
}

function BoardNotFound() {
  const { projectId } = useParams();
  const w = useWorkspace();
  const docs = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/docs`;
  return (
    <NotFound
      kind="record"
      noun="canvas"
      parent={[homeCrumb(w, projectId), { label: 'Docs', to: docs }]}
      back={{ label: 'Go to Docs', href: docs }}
    />
  );
}

/**
 * A board: the canvas engine in a frame, and this page as its server.
 *
 * Every edit in the frame is an op; this page appends it to Convex and feeds
 * the frame everyone else's ops as they arrive. The snapshot is saved only
 * when every op of ours has come back from the server, with the time of the
 * last op seen, so a reload replays exactly what came after it.
 */
function BoardPage() {
  const { projectId, boardId } = useParams();
  const w = useWorkspace();
  const mobile = useIsMobile() || window.matchMedia('(pointer: coarse)').matches;
  const id = boardId as Id<'boards'>;
  const backend = useConvex();
  const load = useQuery(api.boards.load, { boardId: id });
  const project = projectId as Id<'projects'> | undefined;
  const agents = useConnectedAIs(!!load?.canEdit, project);
  const [asking, setAsking] = useState(false);
  const media = useQuery(api.boards.media, { boardId: id });
  const [renewedMedia, setRenewedMedia] = useState<{ source: typeof media; value: typeof media }>();
  const renewed = renewedMedia && renewedMedia.source === media ? renewedMedia.value : media;
  // A remote home's pictures as the canvas loads them: against that home's address (src/homes/links.ts).
  const homeOrigin = backend.transport.remote ? backend.transport.origin : '';
  const currentMedia = useMemo(() => renewed && homeMediaLinks(renewed, homeOrigin), [renewed, homeOrigin]);
  const list = useQuery(api.boards.list, { workspaceId: w.workspace._id, projectId: projectId as Id<'projects'> });
  const people = useMentionables();
  const saveSnapshot = useMutation(api.boards.saveSnapshot);
  const update = useMutation(api.boards.update);
  const uploadUrl = useMutation(api.boards.uploadUrl);
  const addMedia = useMutation(api.boards.addMedia);
  const linkPreview = useAction(api.linkPreview.fetchPreview);
  const navigate = useNavigate();

  const frame = useRef<HTMLIFrameElement>(null);
  const [after, setAfter] = useState<number | null>(null);
  // The snapshot the canvas was last handed. Ops at or before it are already in it, and a canvas that
  // reads the board again (a reload of the frame) starts over from the newest snapshot.
  const floor = useRef(0);
  const [opened, setOpened] = useState(0);
  const ops = useQuery(api.boards.ops, after === null ? 'skip' : { boardId: id, after });
  const comments = useQuery(api.boardComments.list, { boardId: id });
  // The comments beside the board: one card's (its id), every card's (''), or closed (null).
  const [talk, setTalk] = useState<string | null>(null);
  const [params, setParams] = useSearchParams();
  const askedCard = params.get('card');
  const [ready, setReady] = useState(false);
  const [presenting, setPresenting] = useState(false);
  const [name, setName] = useState('');
  useTabName(name);
  // How many cards are selected on the canvas when Board actions opens: they can be downloaded on their own.
  const [picked, setPicked] = useState(0);
  const [exporting, setExporting] = useState(false);
  // How many cards the canvas holds (its `cards` tell): none shows how to add one over it.
  const [count, setCount] = useState<number | null>(null);
  const hosted = useLocality() === 'hosted';

  // Bookkeeping for the snapshot rule.
  // Ops already handed to the canvas, by id, with their creation time. Entries at or
  // before the window's start are dropped as the window moves forward.
  const seen = useRef(new Map<string, number>());
  const pendingOwn = useRef(new Set<string>());
  const lastSeen = useRef(0);
  const latestBoard = useRef<Snapshot | null>(null);
  const frameWindow = useRef<CanvasWindow | null>(null);
  // Our ops that the server has not yet stored go through this queue. It belongs to
  // the page, not the canvas, so it keeps sending after the board is left.
  const sendOps = useCallback(
    (boardId: string, ops: QueuedOp[]) =>
      backend.mutation(api.boards.appendOps, { boardId: boardId as Id<'boards'>, ops }),
    [backend],
  );
  const box = useMemo(() => outboxFor(backend, String(id), sendOps, queueStorage()), [backend, id, sendOps]);
  const [unsaved, setUnsaved] = useState(() => box.pending);
  const [stuck, setStuck] = useState(() => box.stuckIn() === 0);
  const snapTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sentInitial = useRef(false);
  const base = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/boards`;
  const docs = `/w/${w.workspace._id}${projectId ? `/p/${projectId}` : ''}/docs`;

  const push = useCallback((name: string, value: unknown) => {
    frame.current?.contentWindow?.postMessage({ atlas: 1, type: 'push', name, value }, location.origin);
  }, []);

  // The board's own keys do the same wherever the keyboard is on this page (boardKeys.ts). Claimed before the
  // app's single keys see them, so N adds a card here and never makes a knowledge page.
  useEffect(() => {
    if (!ready) return;
    const onKey = (e: KeyboardEvent) => {
      const key = boardKey(e);
      if (!key) return;
      e.preventDefault();
      frame.current?.focus();
      push('key', key);
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [ready, push]);

  // Who else is here, and where their pointer and selection are (KOB-109): the canvas draws them.
  const others = useRef<BoardActivity[]>([]);
  const showOthers = useCallback(
    (list: BoardActivity[]) => {
      others.current = list;
      push('people', list);
    },
    [push],
  );
  const { people: present, send: sendPresence } = useBoardPresence(id, showOthers);

  // Media URLs expire even when the board has no new edits. Reauthorize them
  // while this board is open, and discard replies from an old subscription.
  useEffect(() => {
    let active = true;
    let request = 0;
    const renew = async () => {
      const sequence = ++request;
      try {
        const value = await backend.query(api.boards.media, { boardId: id });
        if (active && sequence === request) setRenewedMedia({ source: media, value });
      } catch {
        // Keep the current board usable through transient connection errors.
      }
    };
    const interval = window.setInterval(() => void renew(), 4 * 60 * 1000);
    const onFocus = () => void renew();
    window.addEventListener('focus', onFocus);
    return () => {
      active = false;
      window.clearInterval(interval);
      window.removeEventListener('focus', onFocus);
    };
  }, [backend, id, media]);

  // Start fetching the ops after the snapshot; board.read below moves the window to whichever
  // snapshot the canvas is actually handed.
  useEffect(() => {
    if (load && after === null) {
      setAfter(load.snapshotAt);
      setName(load.name);
    }
  }, [load, after]);
  useEffect(() => {
    if (load) setName(load.name);
  }, [load?.name]); // eslint-disable-line react-hooks/exhaustive-deps

  const boardsForLinks = useMemo(
    () => (list?.boards ?? []).map((b) => ({ kind: 'board', id: b.key, name: b.name, path: b._id, links: [] })),
    [list],
  );
  useEffect(() => {
    if (ready) push('boards', boardsForLinks);
  }, [ready, boardsForLinks, push]);
  useEffect(() => {
    if (ready && currentMedia) push('media', currentMedia);
  }, [ready, currentMedia, push]);
  useEffect(() => {
    if (ready) push('canAsk', agents.length > 0);
  }, [ready, agents.length, push]);
  useEffect(() => {
    // A phone edits too (KOB-89): gestures only move the camera, and a tap selects and writes.
    if (ready && load) push('readonly', !load.canEdit);
  }, [ready, load?.canEdit]); // eslint-disable-line react-hooks/exhaustive-deps
  // How many open threads each card has, for its badge, and whether this person may comment (KOB-107).
  const counts = useMemo(() => {
    const open: Record<string, number> = {};
    for (const t of comments?.threads ?? []) if (!t.resolved) open[t.cardId] = (open[t.cardId] ?? 0) + 1;
    return JSON.stringify(open);
  }, [comments]);
  useEffect(() => {
    if (ready)
      push('comments', { counts: JSON.parse(counts) as Record<string, number>, canComment: !!comments?.canComment });
  }, [ready, counts, comments?.canComment, push]);
  // An inbox item about a comment opens the board at its card, with the card's comments showing (KOB-156).
  useEffect(() => {
    if (!ready || !askedCard) return;
    setTalk(askedCard);
    push('showCard', askedCard);
    setParams(
      (now) => {
        now.delete('card');
        return now;
      },
      { replace: true },
    );
  }, [ready, askedCard, push, setParams]);
  // A canvas that has just opened (or reopened) has drawn nobody yet.
  useEffect(() => {
    if (ready) push('people', others.current);
  }, [ready, push]);

  // Waiting-to-save count, said only once it is stuck, and retry when the connection returns.
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const check = () => {
      clearTimeout(timer);
      setUnsaved(box.pending);
      const wait = box.stuckIn();
      setStuck(wait === 0);
      if (wait) timer = setTimeout(check, wait);
    };
    const off = box.subscribe(check);
    check();
    return () => {
      off();
      clearTimeout(timer);
    };
  }, [box]);
  useEffect(() => {
    const online = () => box.retry();
    window.addEventListener('online', online);
    return () => window.removeEventListener('online', online);
  }, [box]);

  /* A snapshot is saved only when the canvas it came from had nothing of its own
     unconfirmed, and it is saved with the cursor the canvas gave for that moment.
     The cursor is not this page's latest op: that op may not be in the snapshot yet. */
  const trySnapshot = useCallback(() => {
    if (snapTimer.current) clearTimeout(snapTimer.current);
    snapTimer.current = setTimeout(() => {
      const snap = latestBoard.current;
      if (!snap || pendingOwn.current.size || snap.pending || !load?.canEdit) return;
      latestBoard.current = null;
      void saveSnapshot({ boardId: id, board: snap.board, at: snap.at }).catch(() => {
        latestBoard.current = snap;
      });
    }, 1500);
  }, [id, load?.canEdit, saveSnapshot]);

  // New ops from the server: ours confirm, everyone else's go into the canvas.
  useEffect(() => {
    if (!ops || !ready) return;
    const names = new Map(people.map((p) => [p.id, p.name]));
    const fresh = [];
    for (const o of ops) {
      if (o._creationTime <= floor.current) {
        // Already in the snapshot the canvas holds (a window from before it was handed a newer one).
        pendingOwn.current.delete(o.hid);
        continue;
      }
      if (seen.current.has(o._id)) continue;
      seen.current.set(o._id, o._creationTime);
      lastSeen.current = Math.max(lastSeen.current, o._creationTime);
      pendingOwn.current.delete(o.hid);
      fresh.push({
        hid: o.hid,
        label: o.label,
        op: o.op,
        inv: o.inv,
        t: o._creationTime,
        by: names.get(o.by) ?? 'someone',
        mine: o.by === w.me._id,
      });
    }
    if (fresh.length || !sentInitial.current) {
      push('ops', { entries: fresh, initial: !sentInitial.current });
      sentInitial.current = true;
    }
    if (!pendingOwn.current.size && latestBoard.current) trySnapshot();
    // A long session: move the window forward so the subscription stays small.
    // Every change refetches the whole window, so keep it short.
    const start = after === null ? null : nextWindow(ops.length, after, lastSeen.current);
    if (start !== null && start !== after) {
      // Ops at or before the new start are never returned again: forget them too.
      for (const [opId, t] of seen.current) if (t <= start) seen.current.delete(opId);
      setAfter(start);
    }
  }, [ops, ready, people, push, trySnapshot, after, opened, w.me._id]);

  // Install before the frame can send hello; a passive effect can miss it.
  useLayoutEffect(() => {
    const onMessage = async (e: MessageEvent) => {
      if (e.source !== frame.current?.contentWindow || e.origin !== location.origin) return;
      const m = e.data as Msg;
      if (!m || m.atlas !== 1) return;
      if (m.type === 'tell') {
        if (m.name === 'toast') toast(String(m.value));
        else if (m.name === 'ask') setAsking(true);
        else if (m.name === 'ready') setReady(true);
        else if (m.name === 'presenting') setPresenting(!!m.value);
        else if (m.name === 'cards') setCount(typeof m.value === 'number' ? m.value : null);
        else if (m.name === 'pointer') {
          const at = m.value as { x?: unknown; y?: unknown } | null;
          sendPresence(
            at && typeof at.x === 'number' && typeof at.y === 'number' ? { x: at.x, y: at.y } : { x: null, y: null },
          );
        } else if (m.name === 'picked') sendPresence({ card: typeof m.value === 'string' ? m.value : null });
        else if (m.name === 'comments' && m.value && typeof m.value === 'object') {
          const cardId = (m.value as { cardId?: unknown }).cardId;
          setTalk(typeof cardId === 'string' ? cardId : '');
        } else if (m.name === 'open') navigate(`${base}/${String(m.value)}`);
        else if (m.name === 'navigate' && m.value === 'boards') navigate(docs);
        else if (m.name === 'shortcut' && m.value && typeof m.value === 'object') {
          const key = m.value as {
            key?: string;
            code?: string;
            metaKey?: boolean;
            ctrlKey?: boolean;
            altKey?: boolean;
            shiftKey?: boolean;
            typing?: boolean;
          };
          // A key typed into text on the canvas is the canvas's (⌘B means bold there); only ⌘K reaches the app.
          if (
            (key.metaKey || key.ctrlKey) &&
            typeof key.key === 'string' &&
            (!key.typing || key.key.toLowerCase() === 'k')
          ) {
            window.dispatchEvent(
              new KeyboardEvent('keydown', {
                key: key.key,
                code: key.code,
                metaKey: !!key.metaKey,
                ctrlKey: !!key.ctrlKey,
                altKey: !!key.altKey,
                shiftKey: !!key.shiftKey,
                bubbles: true,
              }),
            );
          }
        }
        return;
      }
      const reply = (value: unknown) =>
        frame.current?.contentWindow?.postMessage(
          { atlas: 1, type: 'reply', id: m.id, ok: true, value },
          location.origin,
        );
      const fail = (err: unknown) =>
        frame.current?.contentWindow?.postMessage(
          { atlas: 1, type: 'reply', id: m.id, ok: false, error: errorText(err) },
          location.origin,
        );
      const p = m.params ?? {};
      try {
        switch (m.method) {
          case 'hello':
            return reply({
              boardId: id,
              canEdit: !!load?.canEdit,
              media: currentMedia ?? {},
              boards: boardsForLinks,
              fonts: canvasFonts,
            });
          case 'board.read': {
            // The newest snapshot, and every op after it from scratch: a canvas that reads again (the frame
            // reloaded) holds nothing it was sent before, and a snapshot newer than the window's start
            // (another viewer's save, or an agent's write) already holds the ops before it.
            const at = load?.snapshotAt ?? 0;
            floor.current = at;
            seen.current.clear();
            lastSeen.current = at;
            sentInitial.current = false;
            // Changes the old frame was waiting on are in this snapshot (an agent's write folded them in)
            // or still in the outbox, and come back as ops after it. Either way, nothing waits on them.
            pendingOwn.current.clear();
            setAfter(at);
            setOpened((n) => n + 1);
            return reply({ board: load?.board, history: '', name: load?.name, path: id, snapshotAt: at });
          }
          case 'board.history': {
            // The changes the snapshot already holds, as the canvas's history; without
            // them a reload emptied the History tab and undo had nothing to take back.
            // Asked for once the board is open, so opening never waits on it.
            let history = '';
            if (load) {
              const names = new Map(people.map((p) => [p.id, p.name]));
              // Up to the snapshot the canvas opened, which a newer one may have replaced since.
              // If the read fails, undo just starts from here.
              const at = typeof p.at === 'number' ? p.at : load.snapshotAt;
              type Row = { hid: string; label: string; op: string; inv: string; by: string; _creationTime: number };
              const rows: Row[] = await backend.query(api.boards.history, { boardId: id, at }).catch(() => []);
              history = rows
                .map((r) =>
                  // `mine`: Undo after a reload takes back only this person's changes (KOB-101).
                  JSON.stringify({
                    hid: r.hid,
                    label: r.label,
                    op: JSON.parse(r.op),
                    inv: JSON.parse(r.inv),
                    t: r._creationTime,
                    by: names.get(r.by) ?? 'someone',
                    mine: r.by === w.me._id,
                  }),
                )
                .join('\n');
            }
            return reply(history);
          }
          case 'ops.append': {
            // Queued, not awaited: the queue sends them and keeps trying until they are stored.
            const queued = ((p.entries as unknown[]) ?? [])
              .map((en) => toQueued(en as Record<string, unknown>))
              .filter((en): en is QueuedOp => en !== null);
            for (const q of queued) pendingOwn.current.add(q.hid);
            box.add(queued);
            return reply(true);
          }
          case 'board.save':
            latestBoard.current = {
              board: String(p.board),
              at: Number(p.at) || 0,
              pending: Number(p.pending) || 0,
            };
            trySnapshot();
            return reply(true);
          case 'board.create': {
            const made = await backend.mutation(api.boards.create, {
              workspaceId: w.workspace._id,
              projectId: projectId as Id<'projects'> | undefined,
              name: typeof p.name === 'string' && p.name ? p.name : undefined,
              board: String(p.board),
            });
            return reply({ path: made });
          }
          case 'boards.list':
            return reply(boardsForLinks);
          case 'board.rename':
            await update({ boardId: id, name: String(p.name) });
            return reply(true);
          case 'media.write': {
            const ext = String((p.ext as string | undefined) || 'png')
              .toLowerCase()
              .replace('jpeg', 'jpg');
            const bytes = Uint8Array.from(atob(String(p.data)), (c) => c.charCodeAt(0));
            const name = `${(await sha256Hex(bytes)).slice(0, 40)}.${ext}`;
            const type = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
            const url = await uploadUrl({ boardId: id });
            // Through the board's home: a remote home's upload goes to that home, signed for it alone.
            const res = await backend.fetch(url, { method: 'POST', headers: { 'Content-Type': type }, body: bytes });
            const sent = (await res.json().catch(() => ({}))) as { storageId?: Id<'_storage'>; error?: string };
            // The server's own words (errorText shows a ConvexError's): this workspace is full, or KRNL OS storage is and who to ask.
            if (!res.ok || !sent.storageId)
              throw new ConvexError(sent.error ?? 'The image could not be uploaded. Try again.');
            const { storageId } = sent;
            const served = await addMedia({ boardId: id, name, storageId });
            return reply({ name, url: served });
          }
          case 'link.preview':
            return reply(await linkPreview({ boardId: id, url: String((p.url as string | undefined) ?? '') }));
          default:
            return fail(new Error(`Not available here: ${m.method}`));
        }
      } catch (err) {
        fail(err);
      }
    };
    const listener = (e: MessageEvent) => void onMessage(e);
    addEventListener('message', listener);
    return () => removeEventListener('message', listener);
  }, [
    id,
    load,
    currentMedia,
    boardsForLinks,
    box,
    backend,
    w.workspace._id,
    w.me._id,
    projectId,
    trySnapshot,
    update,
    uploadUrl,
    addMedia,
    linkPreview,
    navigate,
    base,
    mobile,
    people,
    sendPresence,
  ]);

  /* Leaving: the canvas is still mounted while this cleanup runs, so take what it has
     not handed over yet. Its page is about to go, but the queue keeps sending. */
  useLayoutEffect(
    () => () => {
      const canvas = frameWindow.current;
      try {
        canvas?.Atlas?.settleRun?.();
      } catch {
        // A canvas that has already failed has nothing more to hand over.
      }
      const unsent = (canvas?.Store?.takeUnsent?.() ?? []).map((e) => toQueued(e as Record<string, unknown>));
      const queued = unsent.filter((e): e is QueuedOp => e !== null);
      for (const q of queued) pendingOwn.current.add(q.hid);
      if (queued.length) box.add(queued);
      frameWindow.current = null;
    },
    [box],
  );

  if (load === null) return <BoardNotFound />;

  const command = (cmd: string) => {
    push('command', cmd);
    frame.current?.focus();
  };

  /** Save the board, or the selected cards, as a picture or a PDF (KOB-108). */
  const download = async (format: ExportFormat, which: ExportWhich) => {
    const win = frame.current?.contentWindow as CanvasWindow | null;
    if (!win || exporting) return;
    setExporting(true);
    const toastId = toast.loading(which === 'board' ? 'Drawing the canvas…' : 'Drawing the selection…');
    try {
      const { drawBoard, saveBoard } = await import('@/boards/boardExport');
      // A remote home's pictures are read through its own transport (src/homes).
      const home = backend.transport.remote
        ? { origin: backend.transport.origin, fetch: (path: string) => backend.fetch(path) }
        : null;
      const drawn = await drawBoard(win, which, home);
      if (!drawn) {
        toast.message(
          which === 'board' ? 'This canvas has no cards to download yet.' : 'Select a card to download it.',
          { id: toastId },
        );
        return;
      }
      const title = load?.name || name || 'Canvas';
      // Said only once the file is saved: the desktop app answers with the name it used, or why it could not.
      toastSaved(await saveBoard(drawn.picture, drawn.scene, format, title), { id: toastId });
    } catch (e) {
      // A save that failed says so as every save does ("<name> was not saved. <why>"); drawing that failed, as before.
      toast.error(saveProblem(e, (drawing) => `Could not download the canvas: ${errorText(drawing)}`), { id: toastId });
    } finally {
      setExporting(false);
    }
  };

  const openComments = (comments?.threads ?? []).filter((t) => !t.resolved).length;
  const canEdit = !!load?.canEdit;
  const actions: MenuItemSpec[] = [
    {
      id: 'comments',
      label: openComments ? `Comments (${openComments} open)` : 'Comments',
      icon: MessageSquare,
      disabled: !ready || !comments,
      onSelect: () => setTalk(''),
    },
    { separator: true },
    {
      id: 'png',
      label: 'Download as PNG',
      icon: ImageDown,
      disabled: !ready || exporting,
      onSelect: () => void download('png', 'board'),
    },
    {
      id: 'pdf',
      label: 'Download as PDF',
      icon: FileDown,
      disabled: !ready || exporting,
      onSelect: () => void download('pdf', 'board'),
    },
    ...(picked > 0
      ? [
          { separator: true } as const,
          {
            id: 'png-sel',
            label: 'Download selection as PNG',
            icon: ImageDown,
            disabled: !ready || exporting,
            onSelect: () => void download('png', 'selection'),
          },
          {
            id: 'pdf-sel',
            label: 'Download selection as PDF',
            icon: FileDown,
            disabled: !ready || exporting,
            onSelect: () => void download('pdf', 'selection'),
          },
        ]
      : []),
    ...(canEdit
      ? [
          { separator: true } as const,
          {
            id: 'template',
            label: 'Insert template',
            icon: LayoutTemplate,
            disabled: !ready,
            // A fresh copy each time: the canvas places it beside what is there (KOB-106). The board gets the keys
            // back once the menu has closed, so Undo takes it straight off again.
            items: BOARD_TEMPLATES.map((t) => ({
              id: t.id,
              label: t.name,
              onSelect: () => {
                push('template', t.make(t.name));
                setTimeout(() => frame.current?.focus(), 0);
              },
            })),
          },
          { separator: true } as const,
          {
            id: 'archive',
            label: 'Archive canvas',
            icon: Archive,
            onSelect: () => void archive(),
          },
        ]
      : []),
  ];

  // Archived at once, with Undo (spec 3.11): restoring is the same update.
  async function archive() {
    try {
      await update({ boardId: id, archived: true });
      toast('Canvas archived', {
        duration: 8000,
        action: {
          label: 'Undo',
          onClick: () => void update({ boardId: id, archived: false }).catch((e) => toast.error(errorText(e))),
        },
      });
      navigate(docs);
    } catch (e) {
      toast.error(errorText(e));
    }
  }

  const rename = () => {
    const next = boardRename(name, load?.name);
    if (next.show !== name) setName(next.show);
    if (next.save !== undefined)
      void update({ boardId: id, name: next.save }).catch((err) => toast.error(errorText(err)));
  };

  return (
    <div
      data-presenting={presenting || undefined}
      className={cn('phone-board flex h-(--shell-h) flex-col', presenting && 'fixed inset-0 z-50 h-dvh bg-background')}
    >
      {!presenting && (
        <PageBar
          up={{ label: 'Docs', to: docs }}
          heading
          there={false}
          title={
            <Input
              aria-label="Canvas name"
              value={name}
              readOnly={!canEdit}
              onChange={(e) => setName(e.target.value)}
              onBlur={rename}
              onKeyDown={(e) => {
                if (e.key !== 'Enter' || composing(e)) return;
                // Saved, and the keyboard goes back to the board.
                e.currentTarget.blur();
                frame.current?.focus();
                push('leaveText', true);
              }}
              className="board-name -ml-1.5 h-7 w-auto max-w-full min-w-0 truncate border-transparent bg-transparent px-1.5 text-lg font-medium tracking-display field-sizing-content hover:border-border-strong read-only:hover:border-transparent"
            />
          }
        >
          <div className="flex shrink-0 items-center gap-1">
            {hosted && <BoardPeople people={present} max={mobile ? 2 : 3} />}
            {/* Labelled on a computer, an icon on a phone (which shows no hints). The key works in the canvas. */}
            <Hint label="Present" shortcut="board.present">
              <Button
                variant="ghost"
                size="sm"
                aria-label="Present"
                onClick={() => command('present')}
                disabled={!ready}
              >
                <Play aria-hidden />
                <span className="max-md:hidden">Present</span>
              </Button>
            </Hint>
            <DropdownMenu
              onOpenChange={(open) => {
                if (open)
                  setPicked(
                    (frame.current?.contentWindow as CanvasWindow | null)?.Atlas?.exportPicked?.().length ?? 0,
                  );
              }}
            >
              <Hint label="Canvas actions">
                <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label="Canvas actions" />}>
                  <Ellipsis aria-hidden />
                </DropdownMenuTrigger>
              </Hint>
              <MenuPopup items={actions} width="md" />
            </DropdownMenu>
          </div>
        </PageBar>
      )}
      {stuck && unsaved > 0 && !presenting && (
        <div
          role="status"
          className="flex h-8 shrink-0 items-center gap-3 bg-raised px-4 text-xs text-muted-foreground"
        >
          <span className="min-w-0 flex-1 truncate">
            {unsaved} {unsaved === 1 ? 'change' : 'changes'} not saved yet. They will send when the connection allows
          </span>
          <Button size="xs" variant="ghost" onClick={() => box.retry()}>
            Retry now
          </Button>
        </div>
      )}
      <div className="relative min-h-0 w-full flex-1">
        {load === undefined ? (
          // The canvas's own ground while the board loads: its final layout, with nothing on it yet.
          <div data-slot="board-loading" aria-busy className="board-thumb absolute inset-0 bg-background">
            <span className="sr-only">Loading the canvas</span>
          </div>
        ) : (
          <>
            <iframe
              key={id}
              ref={frame}
              title={`Canvas: ${load.name}`}
              src="/canvas/index.html"
              className="absolute inset-0 size-full border-0 bg-background"
              onLoad={() => {
                frameWindow.current = frame.current?.contentWindow ?? null;
                frame.current?.focus();
              }}
            />
            {!ready && <BoardPreview boardId={id} board={load.board} readonly={!load.canEdit} />}
            {ready && count === 0 && (
              <div className="board-empty-over absolute inset-x-0 top-0">
                <Empty line={emptyBoardLine({ canEdit, touch: mobile })} />
              </div>
            )}
          </>
        )}
      </div>
      {asking && canEdit && <SummonDialog projectId={project} onClose={() => setAsking(false)}
        target={{agents,context:`Draw on KRNL OS canvas ${id}. Read the canvas first and keep the existing cards.`}} />}
      {talk !== null && !presenting && (
        <BoardComments
          boardId={id}
          data={comments}
          cardId={talk || null}
          onClose={() => {
            setTalk(null);
            setTimeout(() => frame.current?.focus(), 0);
          }}
          onCard={(cardId) => setTalk(cardId ?? '')}
          cardName={(cardId) =>
            (frame.current?.contentWindow as CanvasWindow | null)?.Atlas?.cardName?.(cardId) ?? null
          }
          showCard={(cardId) => {
            push('showCard', cardId);
            // On a phone the sheet covers the board: put it away so the card can be seen.
            if (mobile) setTalk(null);
          }}
          mobile={mobile}
        />
      )}
    </div>
  );
}

/**
 * Who is on the board now, you first, each named for a screen reader and in a Hint. Shown once someone else is, and
 * only in a hosted workspace (a local one has one person). Each is their avatar, as on every other screen; the strong
 * colours are for their pointer and its name on the canvas.
 */
function BoardPeople({ people, max }: { people: BoardPerson[]; max: number }) {
  if (people.length < 2) return null;
  const shown = people.slice(0, max);
  const rest = people.slice(max).map((p) => p.name);
  return (
    <ul aria-label="On this canvas" className="mr-1 flex items-center -space-x-1">
      {shown.map((p) => {
        const label = p.me ? `${p.name} (you)` : p.name;
        return (
          <Hint key={p.memberId} label={label}>
            <li className="flex rounded-full ring-2 ring-background">
              <Avatar name={p.name} size="md" />
              <span className="sr-only">{label}</span>
            </li>
          </Hint>
        );
      })}
      {rest.length > 0 && (
        <Hint label={rest.join(', ')}>
          <li className="grid size-6 place-items-center rounded-full bg-fill-selected text-2xs font-medium text-muted-foreground tabular-nums ring-2 ring-background">
            <span aria-hidden>+{rest.length}</span>
            <span className="sr-only">and {rest.join(', ')}</span>
          </li>
        </Hint>
      )}
    </ul>
  );
}
