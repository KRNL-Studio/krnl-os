import { forwardRef, useEffect, useImperativeHandle, useRef, useState } from 'react';
import { format } from 'date-fns';
import { subtree, type MNode, type Tree } from './layout';

export type MapHandle = { fit: () => void; zoom: (factor: number) => void; show: (nodes: MNode[]) => void };

type Props = {
  tree: Tree;
  /** A project or topic being looked at, or null. */
  focusId: string | null;
  /** The session whose panel is open, or null. */
  selectedId: string | null;
  /** Search result: what matched, and what has to stay lit to keep the matches connected. */
  found: { hit: Set<MNode>; keep: Set<MNode> } | null;
  /** Changes when the data is filtered, so the camera refits; plain data updates leave it alone. */
  fitKey: string;
  /** Pixels at the right and bottom covered by the side panel or sheet. */
  inset: { right: number; bottom: number };
  onFocus: (id: string | null) => void;
  onSelect: (id: string | null) => void;
};

type Colors = { bg: string; fg: string; muted: string; border: string; hues: string[]; sun: string; open: string };
// Not --room-inbox: it reads as orange, which is kept for what waits on you.
const HUES = ['--room-chat', '--room-docs', '--room-boards', '--room-issues', '--room-agents'];
const K_MIN = 0.06;
const K_MAX = 6;
const FONT = '"Geist Variable", ui-sans-serif, system-ui, sans-serif';

const reduce = () => window.matchMedia('(prefers-reduced-motion: reduce)').matches;
const clamp = (v: number, a: number, b: number) => Math.min(Math.max(v, a), b);
const ease = (t: number) => (t < 0.5 ? 4 * t * t * t : 1 - Math.pow(-2 * t + 2, 3) / 2);

function readColors(el: Element): Colors {
  const cs = getComputedStyle(el);
  const v = (n: string, d: string) => cs.getPropertyValue(n).trim() || d;
  // Fallbacks are the light theme's values (src/index.css), used only if a token is missing.
  return { bg: v('--background', '#ffffff'), fg: v('--foreground', '#1c1c1b'), muted: v('--muted-foreground', '#5e5e59'), border: v('--border', 'rgb(28 28 27 / 0.08)'), hues: HUES.map((h) => v(h, '#8f8f89')), sun: v('--room-boards', '#b0862a'), open: v('--info-fg', '#2a5fa8') };
}

const baseR = (n: MNode) => (n.kind === 'root' ? 15 : n.kind === 'project' ? Math.min(15, 8 + Math.sqrt(n.count) * 0.9) : n.kind === 'topic' ? Math.min(10, 4.5 + Math.sqrt(n.count) * 1.2) : n.kind === 'session' ? 3.6 : 3.2);
const FONTS: Record<MNode['kind'], string> = { root: '700 15px', project: '650 13.5px', topic: '560 12px', session: '450 11.5px', decision: '450 11px', open: '450 11px' };
const MAXW: Record<MNode['kind'], number> = { root: 120, project: 210, topic: 190, session: 200, decision: 230, open: 230 };

/** The map itself: a canvas, so a thousand nodes pan and zoom at the frame rate. Labels are chosen per
 *  frame from what is on screen, biggest and most important first, and skipped when they would overlap. */
export const MapCanvas = forwardRef<MapHandle, Props>(function MapCanvas(props, ref) {
  const wrap = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const mini = useRef<HTMLCanvasElement>(null);
  const live = useRef(props);
  live.current = props;
  const api = useRef<MapHandle>({ fit: () => {}, zoom: () => {}, show: () => {} });
  const [tip, setTip] = useState<{ n: MNode; x: number; y: number } | null>(null);

  useImperativeHandle(ref, () => ({ fit: () => api.current.fit(), zoom: (f) => api.current.zoom(f), show: (n) => api.current.show(n) }), []);

  useEffect(() => {
    const host = wrap.current!;
    const cv = canvas.current!;
    const ctx = cv.getContext('2d')!;
    const mc = mini.current!;
    const mctx = mc.getContext('2d')!;
    let W = 1;
    let H = 1;
    let dpr = 1;
    const cam = { cx: 0, cy: 0, k: 0.5 };
    let tween: { from: typeof cam; to: typeof cam; t0: number; ms: number } | null = null;
    let colors = readColors(host);
    let raf = 0;
    let last = 0;
    let hover: MNode | null = null;
    let scopeSet: Set<MNode> | null = null;
    let scopeNode: MNode | null = null;
    let seenTree: Tree | null = null;
    let seenScope = '';
    let seenFit = '';
    const widths = new Map<string, number>();
    const pointers = new Map<number, { x: number; y: number }>();
    let drag: { x: number; y: number; moved: boolean; pinch: number } | null = null;

    const toS = (x: number, y: number): [number, number] => [(x - cam.cx) * cam.k + W / 2, (y - cam.cy) * cam.k + H / 2];
    const visibleW = () => Math.max(W - live.current.inset.right, 120);
    const visibleH = () => Math.max(H - live.current.inset.bottom, 120);

    const ask = () => {
      if (!raf) raf = requestAnimationFrame(frame);
    };

    // ---- camera
    const camFor = (nodes: MNode[], pad = 0.82, maxK = 3.2) => {
      let x0 = Infinity, y0 = Infinity, x1 = -Infinity, y1 = -Infinity;
      for (const n of nodes) {
        x0 = Math.min(x0, n.x); y0 = Math.min(y0, n.y); x1 = Math.max(x1, n.x); y1 = Math.max(y1, n.y);
      }
      if (!isFinite(x0)) return { ...cam };
      const w = Math.max(x1 - x0, 140), h = Math.max(y1 - y0, 140);
      const k = clamp(Math.min((visibleW() * pad) / w, (visibleH() * pad) / h), K_MIN, maxK);
      // Centre it in the part of the screen the panel leaves free.
      return { k, cx: (x0 + x1) / 2 + live.current.inset.right / 2 / k, cy: (y0 + y1) / 2 + live.current.inset.bottom / 2 / k };
    };
    const goTo = (to: typeof cam, ms = 560) => {
      if (reduce()) ms = 0;
      if (!ms) { Object.assign(cam, to); tween = null; } else tween = { from: { ...cam }, to, t0: performance.now(), ms };
      ask();
    };
    const fitAll = (ms?: number) => goTo(camFor(live.current.tree.nodes.filter((n) => n.level < 4), 0.82, 1.4), ms);
    const zoomAt = (factor: number, sx: number, sy: number) => {
      const k = clamp(cam.k * factor, K_MIN, K_MAX);
      const wx = (sx - W / 2) / cam.k + cam.cx, wy = (sy - H / 2) / cam.k + cam.cy;
      cam.k = k; cam.cx = wx - (sx - W / 2) / k; cam.cy = wy - (sy - H / 2) / k;
      tween = null;
      ask();
    };
    api.current = {
      fit: () => fitAll(),
      zoom: (f) => { const t = tween?.to ?? cam; const k = clamp(t.k * f, K_MIN, K_MAX); goTo({ k, cx: t.cx, cy: t.cy }, 260); },
      show: (nodes) => goTo(camFor(nodes, 0.7, 2.2)),
    };

    // ---- size
    const resize = () => {
      const r = host.getBoundingClientRect();
      dpr = Math.min(window.devicePixelRatio || 1, 2);
      W = Math.max(r.width, 1); H = Math.max(r.height, 1);
      cv.width = Math.round(W * dpr); cv.height = Math.round(H * dpr);
      const m = mc.getBoundingClientRect();
      mc.width = Math.round(m.width * dpr); mc.height = Math.round(m.height * dpr);
      ask();
    };
    const ro = new ResizeObserver(resize);
    ro.observe(host);
    resize();

    const theme = new MutationObserver(() => { colors = readColors(host); ask(); });
    theme.observe(document.documentElement, { attributes: true, attributeFilter: ['class'] });

    // ---- scope: what is lit, what dims
    const refreshScope = () => {
      const p = live.current;
      const id = p.selectedId ?? p.focusId;
      const key = `${p.tree.nodes.length}:${id ?? ''}`;
      if (seenTree === p.tree && key === seenScope) return;
      const tree = p.tree;
      scopeNode = id ? tree.byId.get(id) ?? null : null;
      scopeSet = null;
      if (scopeNode) {
        scopeSet = new Set(subtree(scopeNode));
        for (let a = scopeNode.parent; a; a = a.parent) scopeSet.add(a);
      }
      if (seenTree !== tree) {
        const first = seenTree === null;
        seenTree = tree;
        seenScope = key;
        if (first) seenFit = p.fitKey;
        for (const n of tree.nodes) { n.alpha = first ? 1 : n.alpha; n.grow = n.level === 4 ? 0 : 1; }
        if (first) { fitAll(0); if (scopeNode) zoomToScope(0); }
        else if (seenFit !== p.fitKey) fitAll();
        seenFit = p.fitKey;
        return;
      }
      seenScope = key;
      if (scopeNode) zoomToScope();
      else fitAll();
    };
    // A session shows itself and its decisions; a branch shows its whole subtree, decisions left for zoom.
    const zoomToScope = (ms?: number) => {
      if (!scopeNode) return;
      const session = scopeNode.kind === 'session';
      const nodes = session ? subtree(scopeNode) : subtree(scopeNode).filter((n) => n.level < 4);
      goTo(camFor(nodes, session ? 0.6 : 0.8, session ? 2.2 : 2), ms);
    };

    // ---- per frame
    const text = (s: string, font: string) => {
      const key = font + s;
      let w = widths.get(key);
      if (w === undefined) { ctx.font = font; w = ctx.measureText(s).width; widths.set(key, w); if (widths.size > 4000) widths.clear(); }
      return w;
    };
    const truncate = (s: string, font: string, max: number) => {
      if (text(s, font) <= max) return s;
      let lo = 1, hi = s.length;
      while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (text(s.slice(0, mid) + '…', font) <= max) lo = mid; else hi = mid - 1; }
      return s.slice(0, lo).trimEnd() + '…';
    };

    function frame(now: number) {
      raf = 0;
      const dt = Math.min(now - (last || now), 64);
      last = now;
      refreshScope();
      const p = live.current;
      const tree = p.tree;
      let busy = false;

      if (tween) {
        const t = clamp((now - tween.t0) / tween.ms, 0, 1);
        const e = ease(t);
        cam.k = Math.exp(Math.log(tween.from.k) + (Math.log(tween.to.k) - Math.log(tween.from.k)) * e);
        cam.cx = tween.from.cx + (tween.to.cx - tween.from.cx) * e;
        cam.cy = tween.from.cy + (tween.to.cy - tween.from.cy) * e;
        if (t >= 1) tween = null; else busy = true;
      }

      // Animate alpha (dimming) and grow (decisions flying out of their session).
      const f = reduce() ? 1 : 1 - Math.exp(-dt / 110);
      const found = p.found;
      for (const n of tree.nodes) {
        let ta = 1;
        if (found) ta = found.keep.has(n) ? 1 : 0.1;
        if (scopeSet) ta = Math.min(ta, scopeSet.has(n) ? 1 : 0.13);
        const tg = n.level < 4 ? 1 : (scopeNode?.kind === 'session' && scopeSet?.has(n)) || found?.hit.has(n) || cam.k >= 2.4 ? 1 : 0;
        if (n.alpha !== ta) { n.alpha += (ta - n.alpha) * f; if (Math.abs(ta - n.alpha) < 0.01) n.alpha = ta; else busy = true; }
        if (n.grow !== tg) { n.grow += (tg - n.grow) * f; if (Math.abs(tg - n.grow) < 0.01) n.grow = tg; else busy = true; }
      }

      const t0 = performance.now();
      draw(p);
      drawMini(p);
      cv.dataset.ms = (performance.now() - t0).toFixed(1);
      if (busy) ask();
    }

    const draw = (p: Props) => {
      const { tree, found } = p;
      const c = colors;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, W, H);
      const k = cam.k;
      const rs = clamp(Math.pow(k, 0.45), 0.7, 2.3);

      // Where each node is on screen this frame.
      for (const n of tree.nodes) {
        let x = n.x, y = n.y;
        if (n.level === 4 && n.grow < 1) { const q = n.parent!; x = q.x + (x - q.x) * n.grow; y = q.y + (y - q.y) * n.grow; }
        [n.sx, n.sy] = toS(x, y);
      }
      const on = (n: MNode) => n.sx > -80 && n.sx < W + 80 && n.sy > -40 && n.sy < H + 40;

      // Links: one gentle curve per child, fanning out along the radius. Curves that look alike (level,
      // colour, how dim) are stroked together, so a thousand links cost a few dozen draw calls.
      ctx.lineCap = 'round';
      const buckets = new Map<number, { level: number; hue: number; a: number; d: number[] }>();
      for (const n of tree.nodes) {
        const q = n.parent;
        if (!q) continue;
        const a = Math.min(q.alpha, n.alpha) * (n.level === 4 ? n.grow : 1);
        if (a < 0.02 || (!on(n) && !on(q))) continue;
        const rm = q.r + (n.r - q.r) * 0.55;
        const [c1x, c1y] = toS(Math.cos(q.ang) * rm, Math.sin(q.ang) * rm);
        const [c2x, c2y] = toS(Math.cos(n.ang) * rm, Math.sin(n.ang) * rm);
        const hue = n.level === 1 ? -1 : n.hue % c.hues.length;
        const id = (n.level * 64 + hue + 1) * 32 + Math.round(a * 20);
        let b = buckets.get(id);
        if (!b) buckets.set(id, (b = { level: n.level, hue, a: Math.round(a * 20) / 20, d: [] }));
        b.d.push(q.sx, q.sy, c1x, c1y, c2x, c2y, n.sx, n.sy);
      }
      for (const b of buckets.values()) {
        ctx.globalAlpha = b.a * (b.level === 1 ? 0.55 : b.level === 2 ? 0.42 : 0.3);
        ctx.strokeStyle = b.hue < 0 ? c.fg : c.hues[b.hue];
        ctx.lineWidth = b.level === 1 ? 2.2 : b.level === 2 ? 1.6 : 1;
        ctx.beginPath();
        for (let i = 0; i < b.d.length; i += 8) {
          ctx.moveTo(b.d[i], b.d[i + 1]);
          ctx.bezierCurveTo(b.d[i + 2], b.d[i + 3], b.d[i + 4], b.d[i + 5], b.d[i + 6], b.d[i + 7]);
        }
        ctx.stroke();
      }

      // Nodes, larger levels last so they sit on top.
      const sel = p.selectedId;
      for (const n of tree.nodes) {
        const a = n.alpha * (n.level === 4 ? n.grow : 1);
        if (a < 0.02 || !on(n)) continue;
        const r = baseR(n) * (n.kind === 'root' ? 1 : rs) * (n === hover ? 1.25 : 1);
        const col = n.kind === 'root' ? c.fg : c.hues[n.hue % c.hues.length];
        ctx.globalAlpha = a * (n.state ? 0.5 : 1);
        ctx.beginPath();
        if (n.kind === 'decision') {
          ctx.moveTo(n.sx, n.sy - r * 1.3); ctx.lineTo(n.sx + r * 1.3, n.sy); ctx.lineTo(n.sx, n.sy + r * 1.3); ctx.lineTo(n.sx - r * 1.3, n.sy); ctx.closePath();
          ctx.fillStyle = c.sun; ctx.fill();
        } else if (n.kind === 'open') {
          ctx.arc(n.sx, n.sy, r, 0, 6.2832);
          ctx.fillStyle = c.bg; ctx.fill();
          ctx.strokeStyle = c.open; ctx.lineWidth = 1.8; ctx.stroke();
        } else {
          ctx.arc(n.sx, n.sy, r, 0, 6.2832);
          ctx.fillStyle = col;
          if (n.kind === 'topic') ctx.globalAlpha = a * 0.8;
          if (n.kind === 'session') ctx.globalAlpha = a * 0.9;
          ctx.fill();
          if (n.kind === 'project' || n.kind === 'root') { ctx.lineWidth = 3; ctx.strokeStyle = c.bg; ctx.stroke(); }
        }
        if (n.flagged) {
          ctx.globalAlpha = a; ctx.setLineDash([2, 2]); ctx.strokeStyle = c.sun; ctx.lineWidth = 1.2;
          ctx.beginPath(); ctx.arc(n.sx, n.sy, r + 3, 0, 6.2832); ctx.stroke(); ctx.setLineDash([]);
        }
        if (found?.hit.has(n) || n.id === sel) {
          ctx.globalAlpha = a; ctx.strokeStyle = n.id === sel ? c.fg : c.sun; ctx.lineWidth = 2.4;
          ctx.beginPath(); ctx.arc(n.sx, n.sy, r + 4.5, 0, 6.2832); ctx.stroke();
        }
      }
      ctx.globalAlpha = 1;

      // Labels: chosen by priority, dropped when they would land on one already placed.
      type Cand = { n: MNode; pri: number };
      const cands: Cand[] = [];
      const inSession = scopeNode?.kind === 'session';
      for (const n of tree.nodes) {
        if (!on(n) || n.alpha < 0.3) continue;
        let pri = 99;
        if (n === hover) pri = 0;
        else if (n.id === sel) pri = 1;
        else if (found?.hit.has(n)) pri = 2;
        else if (n.kind === 'root' || n.kind === 'project') pri = 3;
        else if (n.kind === 'topic') pri = 4;
        else if (n.kind === 'session') pri = k >= 0.7 || scopeSet?.has(n) ? 5 : 99;
        else pri = n.grow > 0.6 && (k >= 2.4 || (inSession && scopeSet?.has(n)) || found?.hit.has(n)) ? 6 : 99;
        if (pri < 99) cands.push({ n, pri });
      }
      cands.sort((a, b) => a.pri - b.pri || b.n.weight - a.n.weight);
      const taken: [number, number, number, number][] = [];
      const hit = (x: number, y: number, w: number, h: number) => taken.some((t) => x < t[2] && x + w > t[0] && y < t[3] && y + h > t[1]);
      ctx.textBaseline = 'middle';
      ctx.lineJoin = 'round';
      let placed = 0;
      for (const { n, pri } of cands) {
        if (placed > 220 && pri > 2) break;
        const font = `${FONTS[n.kind]} ${FONT}`;
        const base = n.label + (n.kind === 'project' || n.kind === 'topic' ? '' : '');
        const label = truncate(base, font, pri <= 1 ? 320 : MAXW[n.kind]);
        const suffix = n.kind === 'project' || n.kind === 'topic' ? ` · ${n.count}` : '';
        const w = text(label + suffix, font);
        const h = 15;
        const r = baseR(n) * rs + 6;
        let x: number, y = n.sy - h / 2, align: CanvasTextAlign = 'left';
        if (n.kind === 'root') { x = n.sx - w / 2; y = n.sy + r + 2; align = 'left'; }
        else if (Math.cos(n.ang) >= -0.05) x = n.sx + r;
        else { x = n.sx - r - w; }
        if (hit(x - 2, y - 1, w + 4, h + 2)) continue;
        taken.push([x - 2, y - 1, x + w + 2, y + h + 1]);
        placed++;
        ctx.font = font;
        ctx.textAlign = align;
        const a = Math.min(1, n.alpha * (n.level === 4 ? n.grow : 1) * 1.1);
        ctx.globalAlpha = a;
        ctx.lineWidth = 4;
        ctx.strokeStyle = c.bg;
        const tx = x;
        ctx.strokeText(label, tx, y + h / 2);
        ctx.fillStyle = n.kind === 'session' || n.kind === 'decision' || n.kind === 'open' ? c.muted : c.fg;
        if (n === hover || n.id === sel) ctx.fillStyle = c.fg;
        ctx.fillText(label, tx, y + h / 2);
        if (suffix) {
          const lw = text(label, font);
          ctx.fillStyle = c.muted;
          ctx.font = `450 11px ${FONT}`;
          ctx.strokeText(suffix, tx + lw, y + h / 2);
          ctx.fillText(suffix, tx + lw, y + h / 2);
        }
      }
      ctx.globalAlpha = 1;
    };

    const drawMini = (p: Props) => {
      const m = mc.getBoundingClientRect();
      const mw = m.width, mh = m.height;
      if (!mw) return;
      mctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      mctx.clearRect(0, 0, mw, mh);
      const R = p.tree.maxR + 60 || 1;
      const s = Math.min(mw, mh) / (R * 2);
      const mx = (x: number) => mw / 2 + x * s, my = (y: number) => mh / 2 + y * s;
      for (const n of p.tree.nodes) {
        if (n.level > 3) continue;
        mctx.globalAlpha = n.alpha * (n.level === 3 ? 0.55 : 0.9);
        mctx.fillStyle = n.kind === 'root' ? colors.fg : colors.hues[n.hue % colors.hues.length];
        const r = n.level === 3 ? 0.8 : n.level === 2 ? 1.5 : 2.6;
        mctx.beginPath(); mctx.arc(mx(n.x), my(n.y), r, 0, 6.2832); mctx.fill();
      }
      mctx.globalAlpha = 1;
      const vw = W / cam.k, vh = H / cam.k;
      mctx.save();
      mctx.beginPath(); mctx.rect(0, 0, mw, mh); mctx.clip();
      mctx.fillStyle = colors.fg; mctx.globalAlpha = 0.05;
      mctx.fillRect(mx(cam.cx - vw / 2), my(cam.cy - vh / 2), vw * s, vh * s);
      mctx.globalAlpha = 0.55; mctx.strokeStyle = colors.fg; mctx.lineWidth = 1;
      mctx.strokeRect(mx(cam.cx - vw / 2) + 0.5, my(cam.cy - vh / 2) + 0.5, vw * s, vh * s);
      mctx.restore();
    };

    // ---- input
    const pick = (x: number, y: number) => {
      let best: MNode | null = null, bd = Infinity;
      const rs = clamp(Math.pow(cam.k, 0.45), 0.7, 2.3);
      for (const n of live.current.tree.nodes) {
        if (n.alpha < 0.3 || (n.level === 4 && n.grow < 0.6)) continue;
        const d = Math.hypot(n.sx - x, n.sy - y) - baseR(n) * rs;
        if (d < 9 && d < bd) { bd = d; best = n; }
      }
      return best;
    };
    const rect = () => cv.getBoundingClientRect();
    const down = (e: PointerEvent) => {
      try { cv.setPointerCapture(e.pointerId); } catch { /* synthetic events have no active pointer */ }
      const r = rect();
      pointers.set(e.pointerId, { x: e.clientX - r.left, y: e.clientY - r.top });
      drag = { x: e.clientX, y: e.clientY, moved: false, pinch: pointers.size === 2 ? dist() : 0 };
      tween = null;
      if (hover) { hover = null; setTip(null); }
    };
    const dist = () => { const [a, b] = [...pointers.values()]; return Math.hypot(a.x - b.x, a.y - b.y); };
    const move = (e: PointerEvent) => {
      const r = rect();
      const x = e.clientX - r.left, y = e.clientY - r.top;
      if (!pointers.has(e.pointerId)) {
        const n = pick(x, y);
        if (n !== hover) { hover = n; cv.style.cursor = n ? 'pointer' : 'grab'; setTip(n ? { n, x, y } : null); ask(); }
        else if (n) setTip({ n, x, y });
        return;
      }
      const prev = pointers.get(e.pointerId)!;
      pointers.set(e.pointerId, { x, y });
      if (!drag) return;
      if (Math.hypot(e.clientX - drag.x, e.clientY - drag.y) > 4) drag.moved = true;
      if (pointers.size === 2) {
        const d = dist();
        const [a, b] = [...pointers.values()];
        if (drag.pinch) zoomAt(d / drag.pinch, (a.x + b.x) / 2, (a.y + b.y) / 2);
        drag.pinch = d;
        drag.moved = true;
      } else if (drag.moved) {
        cam.cx -= (x - prev.x) / cam.k; cam.cy -= (y - prev.y) / cam.k;
        if (hover) { hover = null; setTip(null); }
        cv.style.cursor = 'grabbing';
        ask();
      }
    };
    const up = (e: PointerEvent) => {
      const r = rect();
      const was = pointers.size;
      pointers.delete(e.pointerId);
      cv.style.cursor = hover ? 'pointer' : 'grab';
      if (!drag) return;
      if (!drag.moved && was === 1) click(pick(e.clientX - r.left, e.clientY - r.top));
      if (!pointers.size) drag = null;
      else drag.pinch = 0;
    };
    const click = (n: MNode | null) => {
      const p = live.current;
      if (!n || n.kind === 'root') { p.onSelect(null); p.onFocus(null); return; }
      if (n.kind === 'project' || n.kind === 'topic') { p.onSelect(null); p.onFocus(p.focusId === n.id && !p.selectedId ? (n.parent?.kind === 'root' ? null : n.parent!.id) : n.id); return; }
      const s = n.kind === 'session' ? n : n.parent!;
      p.onSelect(s.id);
    };
    const wheel = (e: WheelEvent) => {
      e.preventDefault();
      const r = rect();
      const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaY;
      zoomAt(Math.exp(-dy * (e.ctrlKey ? 0.01 : 0.0016)), e.clientX - r.left, e.clientY - r.top);
    };
    const leave = () => { if (hover) { hover = null; setTip(null); ask(); } };
    const key = (e: KeyboardEvent) => {
      const step = 80 / cam.k;
      if (e.key === '+' || e.key === '=') api.current.zoom(1.3);
      else if (e.key === '-') api.current.zoom(1 / 1.3);
      else if (e.key === '0') fitAll();
      else if (e.key === 'Escape') { live.current.onSelect(null); live.current.onFocus(null); }
      else if (e.key === 'ArrowLeft') { cam.cx -= step; ask(); }
      else if (e.key === 'ArrowRight') { cam.cx += step; ask(); }
      else if (e.key === 'ArrowUp') { cam.cy -= step; ask(); }
      else if (e.key === 'ArrowDown') { cam.cy += step; ask(); }
      else return;
      e.preventDefault();
    };
    const miniDown = (e: PointerEvent) => {
      const m = mc.getBoundingClientRect();
      const R = live.current.tree.maxR + 60 || 1;
      const s = Math.min(m.width, m.height) / (R * 2);
      const set = (ev: PointerEvent) => { cam.cx = (ev.clientX - m.left - m.width / 2) / s; cam.cy = (ev.clientY - m.top - m.height / 2) / s; tween = null; ask(); };
      try { mc.setPointerCapture(e.pointerId); } catch { /* synthetic */ }
      set(e);
      const mv = (ev: PointerEvent) => set(ev);
      const end = () => { mc.removeEventListener('pointermove', mv); mc.removeEventListener('pointerup', end); };
      mc.addEventListener('pointermove', mv);
      mc.addEventListener('pointerup', end);
    };

    cv.addEventListener('pointerdown', down);
    cv.addEventListener('pointermove', move);
    cv.addEventListener('pointerup', up);
    cv.addEventListener('pointercancel', up);
    cv.addEventListener('pointerleave', leave);
    cv.addEventListener('wheel', wheel, { passive: false });
    cv.addEventListener('keydown', key);
    mc.addEventListener('pointerdown', miniDown);
    ask();
    // The parent changes what is lit or where the panel sits: redraw and re-aim.
    const poke = () => ask();
    host.addEventListener('map:poke', poke);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
      theme.disconnect();
      cv.removeEventListener('pointerdown', down);
      cv.removeEventListener('pointermove', move);
      cv.removeEventListener('pointerup', up);
      cv.removeEventListener('pointercancel', up);
      cv.removeEventListener('pointerleave', leave);
      cv.removeEventListener('wheel', wheel);
      cv.removeEventListener('keydown', key);
      mc.removeEventListener('pointerdown', miniDown);
      host.removeEventListener('map:poke', poke);
    };
  }, []);

  // Any change of props wakes the render loop (it reads them from `live`).
  useEffect(() => {
    wrap.current?.dispatchEvent(new Event('map:poke'));
  }, [props.tree, props.fitKey, props.focusId, props.selectedId, props.found, props.inset.right, props.inset.bottom]);

  const n = tip?.n;
  return (
    <div ref={wrap} className="absolute inset-0 overflow-hidden bg-background">
      <canvas ref={canvas} tabIndex={0} aria-label="Map of your history. Drag or use the arrow keys to pan, scroll, pinch or press plus and minus to zoom, click a branch to focus it. Press Tab for a list of the branches." className="block size-full cursor-grab touch-none outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset" />
      <div className="pointer-events-none absolute bottom-3 left-3 z-10 rounded-xl bg-card/90 p-1 shadow-raised backdrop-blur max-sm:hidden">
        <canvas ref={mini} aria-hidden className="pointer-events-auto block h-[104px] w-[140px] cursor-crosshair" />
      </div>
      {tip && n && (
        <div className="pointer-events-none absolute z-20 max-w-xs rounded-lg bg-popover px-2.5 py-1.5 text-xs shadow-float" style={{ left: Math.min(tip.x + 14, (wrap.current?.clientWidth ?? 600) - 280), top: tip.y + 16 }}>
          <p className="font-medium text-foreground">{n.label}</p>
          <p className="mt-0.5 text-muted-foreground">
            {n.kind === 'project' || n.kind === 'topic' ? `${n.count} session${n.count === 1 ? '' : 's'}` : n.kind === 'session' && n.meta ? `${n.meta.project} · ${n.meta.messages} messages · ${format(n.meta.endedAt, 'd MMM yyyy')}` : n.kind === 'decision' ? 'Decision' : n.kind === 'open' ? 'Open work' : ''}
            {n.meta?.kind ? ` · ${n.meta.kind}` : ''}
          </p>
        </div>
      )}
    </div>
  );
});
