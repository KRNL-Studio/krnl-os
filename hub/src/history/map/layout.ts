/** The map's data and geometry: project > topic > session > decision or open work, laid out
 *  radially around the root. Pure functions, no DOM, so they are easy to test. */

export type Kind = 'root' | 'project' | 'topic' | 'session' | 'decision' | 'open';

export type SessionRow = {
  id: string;
  title: string;
  project: string;
  source: string;
  topic?: string;
  kind?: string;
  outcome?: string;
  flagged?: boolean;
  endedAt: number;
  messages: number;
};
export type ItemRow = { id: string; session: string; type: 'decision' | 'open'; seq: number; text: string; state?: 'superseded' | 'resolved'; flagged?: boolean };
export type Filters = { project: string; kind: string; outcome: string };

export type MNode = {
  id: string;
  kind: Kind;
  level: number;
  label: string;
  /** Lower-cased words this node can be found by. */
  hay: string;
  parent: MNode | null;
  children: MNode[];
  /** Index of the project it belongs to (colour). */
  hue: number;
  count: number;
  weight: number;
  sessionId?: string;
  seq?: number;
  flagged?: boolean;
  state?: 'superseded' | 'resolved';
  meta?: SessionRow;
  // Geometry, fixed once laid out.
  a0: number;
  a1: number;
  ang: number;
  r: number;
  x: number;
  y: number;
  // Animated by the canvas.
  alpha: number;
  grow: number;
  /** Screen position of the last frame (for hit tests). */
  sx: number;
  sy: number;
};

export type Tree = { root: MNode; nodes: MNode[]; byId: Map<string, MNode>; projects: MNode[]; sessions: number; maxR: number };

const RINGS = [0, 200, 400, 640];
const mk = (id: string, kind: Kind, level: number, label: string, hay = label): MNode => ({
  id, kind, level, label, hay: hay.toLowerCase(), parent: null, children: [], hue: 0, count: 0, weight: 1,
  a0: 0, a1: 0, ang: 0, r: 0, x: 0, y: 0, alpha: 1, grow: 1, sx: 0, sy: 0,
});

const SHORT = 'Too short to label';
const UNLABELLED = 'Not labelled yet';

export function buildTree(sessionRows: SessionRow[], itemRows: ItemRow[], f: Filters): Tree {
  const items = new Map<string, ItemRow[]>();
  for (const i of itemRows) (items.get(i.session) ?? items.set(i.session, []).get(i.session)!).push(i);

  const byProject = new Map<string, Map<string, MNode[]>>();
  let sessions = 0;
  for (const s of sessionRows) {
    if ((f.project && s.project !== f.project) || (f.kind && s.kind !== f.kind) || (f.outcome && s.outcome !== f.outcome)) continue;
    const n = mk(s.id, 'session', 3, s.title, `${s.title} ${s.topic ?? ''} ${s.kind ?? ''} ${s.outcome ?? ''} ${s.project}`);
    n.sessionId = s.id;
    n.count = s.messages;
    n.flagged = s.flagged;
    n.meta = s;
    for (const i of items.get(s.id) ?? []) {
      const c = mk(i.id, i.type, 4, i.text, i.text);
      c.sessionId = s.id;
      c.seq = i.seq;
      c.flagged = i.flagged;
      c.state = i.state;
      c.parent = n;
      n.children.push(c);
    }
    n.children.sort((a, b) => (a.seq ?? 0) - (b.seq ?? 0));
    const topics = byProject.get(s.project) ?? new Map<string, MNode[]>();
    const topic = s.topic ?? (s.messages < 2 ? SHORT : UNLABELLED);
    topics.set(topic, [...(topics.get(topic) ?? []), n]);
    byProject.set(s.project, topics);
    sessions++;
  }

  const root = mk('root', 'root', 0, 'History', 'history');
  const projects: MNode[] = [];
  for (const [name, topics] of byProject) {
    const p = mk(name, 'project', 1, name);
    let groups = [...topics].map(([t, ss]) => ({ t, ss }));
    // Topics of one session crowd the ring: fold them into a single branch when there are many.
    const single = groups.filter((g) => g.ss.length === 1);
    if (single.length > 4) groups = [...groups.filter((g) => g.ss.length > 1), { t: 'One-off sessions', ss: single.flatMap((g) => g.ss) }];
    groups.sort((a, b) => b.ss.length - a.ss.length);
    for (const g of groups) {
      const t = mk(`${name}/${g.t}`, 'topic', 2, g.t, `${g.t} ${name}`);
      t.count = g.ss.length;
      t.parent = p;
      g.ss.sort((a, b) => b.meta!.endedAt - a.meta!.endedAt);
      for (const s of g.ss) {
        s.parent = t;
        t.children.push(s);
      }
      p.children.push(t);
    }
    p.count = p.children.reduce((n, k) => n + k.count, 0);
    p.parent = root;
    projects.push(p);
  }
  projects.sort((a, b) => b.count - a.count);
  projects.forEach((p, i) => (p.hue = i));
  root.children = projects;
  root.count = sessions;

  const nodes: MNode[] = [];
  const walk = (n: MNode, hue: number) => {
    n.hue = hue;
    nodes.push(n);
    n.children.forEach((c) => walk(c, n.kind === 'root' ? c.hue : hue));
  };
  walk(root, 0);
  weigh(root);
  place(root, -Math.PI / 2, (3 * Math.PI) / 2);
  const byId = new Map(nodes.map((n) => [n.id, n]));
  return { root, nodes, byId, projects, sessions, maxR: nodes.reduce((m, n) => Math.max(m, n.r), 0) };
}

/** How much room a node asks for. Damped, so one huge project does not squeeze the rest. */
function weigh(n: MNode): number {
  if (!n.children.length) return (n.weight = n.kind === 'session' ? 1.4 : 1);
  const sum = n.children.reduce((s, c) => s + weigh(c), 0);
  // Decisions fan out around their session, so they ask for little width of their own.
  return (n.weight = n.kind === 'session' ? 1.4 + Math.min(sum, 12) * 0.08 : Math.pow(sum, 0.9));
}

function place(n: MNode, a0: number, a1: number) {
  n.a0 = a0;
  n.a1 = a1;
  n.ang = (a0 + a1) / 2;
  if (n.kind === 'root') {
    n.r = 0;
  } else if (n.kind === 'decision' || n.kind === 'open') {
    // Decisions fan out in an arc around their session, whatever room its wedge has,
    // on two rows so their labels do not collide.
    const q = n.parent!;
    const i = q.children.indexOf(n);
    const m = q.children.length;
    const spread = Math.min(Math.PI * 0.95, 0.46 * Math.max(m - 1, 0));
    const a = q.ang + (m > 1 ? (i / (m - 1) - 0.5) * spread : 0);
    const d = 150 + (i % 2) * 64;
    n.x = q.x + Math.cos(a) * d;
    n.y = q.y + Math.sin(a) * d;
    n.r = Math.hypot(n.x, n.y);
    n.ang = Math.atan2(n.y, n.x);
    return;
  } else {
    n.r = RINGS[n.level];
  }
  n.x = Math.cos(n.ang) * n.r;
  n.y = Math.sin(n.ang) * n.r;
  if (!n.children.length) return;
  const total = n.children.reduce((s, c) => s + c.weight, 0);
  // Keep a small gap between sibling wedges at the outer levels.
  let a = a0;
  for (const c of n.children) {
    const span = ((a1 - a0) * c.weight) / total;
    place(c, a, a + span);
    a += span;
  }
}

/** The node and everything under it. */
export function subtree(n: MNode, into: MNode[] = []) {
  into.push(n);
  for (const c of n.children) subtree(c, into);
  return into;
}

export const isAncestor = (a: MNode, b: MNode) => {
  for (let n: MNode | null = b; n; n = n.parent) if (n === a) return true;
  return false;
};

/** Nodes that match a search, and what that implies for the rest. */
export function search(tree: Tree, q: string) {
  const terms = q.toLowerCase().split(/\s+/).filter((t) => t.length > 1);
  if (!terms.length) return null;
  const hit = new Set<MNode>();
  for (const n of tree.nodes) if (n.kind !== 'root' && terms.every((t) => n.hay.includes(t))) hit.add(n);
  const keep = new Set<MNode>(hit);
  for (const n of hit) for (let p = n.parent; p; p = p.parent) keep.add(p);
  return { hit, keep };
}
