/* Boards to start from (KOB-106): a new board can begin as one of these, and Insert template puts one on a board
   already open, beside what is there. Each is ordinary cards and arrows, so everything in it can be edited,
   moved and deleted like anything else on a board. Ids are made fresh every time, so one board can hold two. */

type Component = { id: string; kind: string; text?: string; [k: string]: unknown };
type Card = {
  id: string;
  x: number;
  y: number;
  width: { mode: 'fixed'; value: number } | { mode: 'hug' };
  height: { mode: 'fixed'; value: number } | { mode: 'hug' };
  chrome: { background: boolean; border: boolean; fill?: string; shape?: string };
  components: Component[];
  children: Card[];
};
type Arrow = { id: string; from: { cardId: string }; to: { cardId: string }; label?: string };
export type TemplateBoard = {
  id: string;
  name: string;
  theme: string;
  flow: false;
  links: [];
  arrows: Arrow[];
  cards: Card[];
};

export type BoardTemplate = { id: string; name: string; description: string; make: (name: string) => TemplateBoard };

const nid = (prefix: string) => prefix + Math.random().toString(36).slice(2, 10);

const text = (kind: string, value: string): Component => ({ id: nid('k'), kind, text: value });
const items = (kind: 'bullets' | 'checklist', list: string[]): Component =>
  kind === 'checklist'
    ? { id: nid('k'), kind, items: list, done: list.map(() => false) }
    : { id: nid('k'), kind, items: list };

/** A card of `width`, as tall as what is in it. */
function card(x: number, y: number, width: number, components: Component[], fill = 'white'): Card {
  return {
    id: nid('c'),
    x,
    y,
    width: { mode: 'fixed', value: width },
    height: { mode: 'hug' },
    chrome: { background: true, border: true, fill },
    components,
    children: [],
  };
}

/** Words with no box round them: a heading over a column. */
function label(x: number, y: number, width: number, components: Component[]): Card {
  return { ...card(x, y, width, components), chrome: { background: false, border: false } };
}

/** A shape for a diagram, the size the canvas gives a new one (SHAPE_SIZE in public/canvas/app.js). */
const SHAPE_SIZE = { rectangle: [200, 110], ellipse: [200, 120], diamond: [220, 150] } as const;
function shape(kind: keyof typeof SHAPE_SIZE, x: number, y: number, words: string, fill = 'white'): Card {
  const [w, h] = SHAPE_SIZE[kind];
  return {
    ...card(x, y, w, [text('text', words)], fill),
    height: { mode: 'fixed', value: h },
    chrome: { background: true, border: true, fill, shape: kind },
  };
}

const arrow = (from: Card, to: Card, label?: string): Arrow => ({
  id: nid('a'),
  from: { cardId: from.id },
  to: { cardId: to.id },
  ...(label ? { label } : {}),
});

const board = (name: string, cards: Card[], arrows: Arrow[] = []): TemplateBoard => ({
  id: nid('b'),
  name,
  theme: 'paper',
  // Laid out as drawn: a board that lays out along its arrows would rearrange the template on opening.
  flow: false,
  links: [],
  arrows,
  cards,
});

export const BOARD_TEMPLATES: BoardTemplate[] = [
  {
    id: 'retrospective',
    name: 'Retrospective',
    description: 'What went well, what to improve and what to try next, with the actions it ends in.',
    make: (name) => {
      const columns = [
        ['Went well', 'sage', ['What helped us most?', 'Who should we thank?']],
        ['To improve', 'blush', ['What slowed us down?', 'What surprised us?']],
        ['Try next', 'sky', ['One thing to start', 'One thing to stop']],
      ] as const;
      const cards = [
        label(0, 0, 1180, [text('title', name), text('text', 'When, and who was there.')]),
        ...columns.flatMap(([heading, fill, prompts], i) => [
          label(i * 420, 170, 340, [text('headline', heading)]),
          ...prompts.map((prompt, j) => card(i * 420, 240 + j * 150, 340, [text('text', prompt)], fill)),
        ]),
        card(0, 580, 1180, [text('headline', 'Actions'), items('checklist', ['Who does what, by when'])], 'butter'),
      ];
      return board(name, cards);
    },
  },
  {
    id: 'plan',
    name: 'Project plan',
    description: 'A goal, the milestones that reach it with their tasks, the launch they lead to, and the risks.',
    make: (name) => {
      const goal = card(440, 0, 300, [text('headline', 'Goal'), text('text', 'What does done look like?')], 'butter');
      const milestones = [1, 2, 3].map((n, i) =>
        card(i * 440, 260, 300, [
          text('headline', `Milestone ${n}`),
          items('checklist', ['First task', 'Second task']),
        ]),
      );
      const launch = shape('ellipse', 490, 640, 'Launch', 'sage');
      const risks = card(880, 0, 300, [text('headline', 'Risks'), items('bullets', ['What could stop us?'])], 'blush');
      return board(
        name,
        [goal, ...milestones, launch, risks],
        [...milestones.map((m) => arrow(goal, m)), ...milestones.map((m) => arrow(m, launch))],
      );
    },
  },
  {
    id: 'decision',
    name: 'Decision flow',
    description: 'A question, the answers it can take, and where each one leads.',
    make: (name) => {
      const start = shape('ellipse', 10, 0, 'Start');
      const question = shape('diamond', 0, 220, 'Is it ready?', 'butter');
      const yes = shape('rectangle', -260, 470, 'Ship it');
      const no = shape('rectangle', 270, 470, "Fix what's missing");
      const done = shape('ellipse', -260, 680, 'Done', 'sage');
      return board(
        name,
        [start, question, yes, no, done],
        [arrow(start, question), arrow(question, yes, 'Yes'), arrow(question, no, 'No'), arrow(yes, done)],
      );
    },
  },
];

export const templateById = (id: string) => BOARD_TEMPLATES.find((t) => t.id === id) ?? null;

/** A template's cards as the boards list draws a board: boxes with their first words. A card as tall as what is
 *  in it has no height yet, so it is given one by how much it holds. */
export function templatePreview(t: BoardTemplate) {
  return t.make(t.name).cards.map((c) => ({
    x: c.x,
    y: c.y,
    w: c.width.mode === 'fixed' ? c.width.value : 380,
    h: c.height.mode === 'fixed' ? c.height.value : 56 + 44 * c.components.length,
    label: (c.components[0]?.text ?? '').slice(0, 36),
  }));
}
