import type { Live } from './live';

/* The sample workspace in the app panel. */

export type ViewName = 'today' | 'inbox' | 'issues' | 'docs' | 'chat' | 'ais';

/** An AI's square face, rather than a person's letter. */
export const BOT = 'bot';

type Fact = [name: string, value: string, hot?: boolean];
type Said = [face: string, who: string, at: string, text: string];

export type Page = {
  /** Who it is from, and what they are doing. */
  from?: [who: string, more: string];
  title: string;
  end?: string;
  text?: string[];
  /** The last lines are being written while you look. */
  writing?: { who: string; text: string };
  /** What an AI has done on it so far. */
  working?: { who: string; steps: [at: string, did: string][] };
  said?: Said[];
  facts?: Fact[];
  /** What the box at the bottom says. */
  say?: string;
};

export type Row = { id: string; face: string; name: string; more: string; unread?: boolean; page: Page };
type Group = { name: string; rows: Row[] };

export type View = {
  name: string;
  /** Beside the sheet, in a project's own colours, or on the sheet itself. */
  look: 'beside' | 'project' | 'sheet';
  groups: Group[];
};

/** Something that waits for the person. It is on Today and in the Inbox, and an answer in one settles it in both. */
export type Ask = Row & {
  /** `later` is only offered in the Inbox, where there is room to say what it means. */
  answers: { say: string; then: string; later?: boolean }[];
};

export const ASKS: Ask[] = [
  {
    id: 'delete',
    face: BOT,
    name: 'Claude wants to delete “Old launch plan” forever',
    more: 'ClipBubble, 14:31',
    unread: true,
    page: {
      from: ['Claude', 'is asking you first, 14:31'],
      title: 'Claude wants to delete “Old launch plan” forever',
      text: ['What is deleted forever can’t be brought back.'],
      facts: [['Old launch plan', 'Doc in ClipBubble']],
    },
    answers: [
      { say: 'Allow once', then: 'Claude deleted it, and will ask again next time.' },
      { say: 'Always allow this', then: 'Claude won’t ask before it deletes things.', later: true },
      { say: 'No', then: 'Claude left it alone.' },
    ],
  },
  {
    id: 'sizes',
    face: BOT,
    name: 'Which sizes should we export?',
    more: 'Codex on CLP-53, 14:20',
    unread: true,
    page: {
      from: ['Codex', 'on CLP-53, 14:20'],
      title: 'Which sizes should we export',
      end: '?',
      text: [
        'The plan says Retina, but it doesn’t say which sizes. Most people only need 1x and 2x. Adding 3x makes each export about a third bigger.',
      ],
      facts: [
        ['Retina export plan', 'Doc by Claude'],
        ['PNG only, no GIFs yet', 'Decision by you'],
      ],
    },
    answers: [
      { say: '1x and 2x', then: 'Codex carries on with 1x and 2x.' },
      { say: 'All three', then: 'Codex carries on with all three.' },
    ],
  },
  {
    id: 'page',
    face: 'M',
    name: 'Can you check the launch page?',
    more: 'Mira in launch, 13:58',
    unread: true,
    page: {
      from: ['Mira', 'in launch, 13:58'],
      title: 'Can you check the launch page',
      end: '?',
      said: [['M', 'Mira', '13:58', 'The new pictures are in. The price is still the old one, I think.']],
    },
    answers: [
      { say: 'Looks good', then: 'Mira knows it looks good.' },
      { say: 'Not yet', then: 'Mira knows to wait.' },
    ],
  },
];

/** Two of the AIs are busy. Today says so. */
export const RUNNING = [
  { name: 'Fixing the colour profile', who: 'Claude' },
  { name: 'Testing Retina exports', who: 'Codex' },
];

export const viewsFor = ({ aiPermissions, sharedMemory }: Live): Record<Exclude<ViewName, 'today'>, View> => ({
  inbox: {
    name: 'Inbox',
    look: 'beside',
    groups: [
      { name: 'Waiting on you', rows: ASKS },
      {
        name: 'Updates',
        rows: [
          {
            id: 'done',
            face: BOT,
            name: 'Edge sampling is done',
            more: 'Codex, 13:40',
            page: {
              from: ['Codex', 'finished CLP-51, 13:40'],
              title: 'Edge sampling is done',
              text: ['Exports are sharp again on a Retina screen. I tested it on the twelve clips from the plan.'],
              facts: [
                ['Checks', '28 of 28'],
                ['Pull request', '#212'],
              ],
            },
          },
        ],
      },
    ],
  },
  issues: {
    name: 'Issues',
    look: 'project',
    groups: [
      {
        name: 'In progress',
        rows: [
          {
            id: 'CLP-52',
            face: 'doing',
            name: 'Colour profile is lost',
            more: 'Claude',
            page: {
              title: 'Colour profile is lost',
              text: ['A copied image looks right in the app and washed out once it’s exported.'],
              working: {
                who: 'Claude',
                steps: [
                  ['14:31', 'Read the plan and 2 decisions'],
                  ['14:38', 'Changed exporter/profile.swift'],
                  ['14:44', 'Running the tests, 31 of 31'],
                ],
              },
              facts: [
                ['Pull request', '#213'],
                ['From', 'Retina export plan'],
              ],
              say: 'Say something, or ask an AI',
            },
          },
          {
            id: 'CLP-53',
            face: 'doing',
            name: 'Export sizes',
            more: 'Codex',
            page: {
              title: 'Export sizes',
              text: ['Codex asked which sizes to export. The question is in your inbox.'],
              facts: [
                ['With', 'Codex, on your studio PC'],
                ['From', 'Retina export plan'],
              ],
              say: 'Say something, or ask an AI',
            },
          },
        ],
      },
      {
        name: 'To do',
        rows: [
          {
            id: 'CLP-54',
            face: 'todo',
            name: 'Search inside images',
            more: 'Nobody yet',
            page: {
              title: 'Search inside images',
              text: ['Find a screenshot by the words in it. Start with English.'],
              facts: [['With', 'Nobody yet']],
              say: 'Say something, or ask an AI',
            },
          },
        ],
      },
      {
        name: 'Done',
        rows: [
          {
            id: 'CLP-51',
            face: 'done',
            name: 'Edge sampling',
            more: 'Codex',
            page: {
              title: 'Edge sampling',
              text: ['Exports are sharp again on a Retina screen.'],
              facts: [
                ['Checks', '28 of 28'],
                ['Pull request', '#212'],
              ],
              say: 'Say something, or ask an AI',
            },
          },
        ],
      },
    ],
  },
  docs: {
    name: 'Docs',
    look: 'beside',
    groups: [
      {
        name: 'ClipBubble',
        rows: [
          {
            id: 'launch',
            face: 'docs',
            name: 'Launch post',
            more: 'Claude is writing',
            page: {
              title: 'Copy here. Drop there',
              text: [
                'You copy a picture, then an address, then a colour. By the time you need the picture, it’s gone. ClipBubble keeps the last three things you copied in a small bubble above your work.',
              ],
              writing: { who: 'Claude', text: 'Pick one up and drop it where it belongs.' },
            },
          },
          {
            id: 'export',
            face: 'docs',
            name: 'Retina export plan',
            more: 'Claude, today',
            page: {
              title: 'Retina export plan',
              text: [
                'Exports look soft because we resize before we sample the edges. We’ll sample first, keep the colour profile, and test against twelve real clips.',
                'PNG comes first. GIFs wait until people ask for them.',
              ],
              facts: [
                ['CLP-51 Edge sampling', 'Done'],
                ['CLP-52 Colour profile is lost', 'In progress', true],
              ],
            },
          },
        ],
      },
      {
        name: 'Studio',
        rows: [
          ...(sharedMemory
            ? [
                {
                  id: 'me',
                  face: 'today',
                  name: 'About me',
                  more: 'Every AI reads this first',
                  page: {
                    title: 'About me',
                    facts: [
                      ['I make tools for people who build with AI', 'You'],
                      ['Plain words, short sentences', 'Claude'],
                      ['Don’t expect answers before eleven', 'ChatGPT'],
                      ['Ask me before you spend money', 'You'],
                    ] as Fact[],
                  },
                },
              ]
            : []),
          {
            id: 'prices',
            face: 'docs',
            name: 'Prices',
            more: 'You',
            page: {
              title: 'Prices',
              text: ['Free on Mac, Windows and Linux. A longer memory and your own colours are five dollars, once.'],
            },
          },
        ],
      },
    ],
  },
  chat: {
    name: 'Chat',
    look: 'beside',
    groups: [
      {
        name: 'Channels',
        rows: [
          {
            id: 'launch',
            face: '#',
            name: 'launch',
            more: 'Codex: I need your OK',
            unread: true,
            page: {
              title: 'launch',
              said: [
                ['M', 'Mira', '10:02', 'Is the Mac build ready for testers?'],
                [BOT, 'Codex', '10:02', 'Yes. Build 214 passed all 28 checks.'],
                ['Y', 'You', '10:04', 'Send it to the first ten people, please.'],
                [BOT, 'Codex', '10:04', 'I need your OK before I invite people.'],
              ],
              say: 'Message everyone, or @ an AI',
            },
          },
        ],
      },
      {
        name: 'People',
        rows: [
          {
            id: 'mira',
            face: 'M',
            name: 'Mira',
            more: 'See you at four',
            page: {
              title: 'Mira',
              said: [['M', 'Mira', '12:15', 'See you at four. I’ll bring the prints.']],
              say: 'Message Mira',
            },
          },
        ],
      },
    ],
  },
  ais: {
    name: 'Your AIs',
    look: 'sheet',
    groups: [
      {
        name: 'Connected',
        rows: [
          {
            id: 'claude',
            face: BOT,
            name: 'Claude',
            more: 'Fixing the colour profile',
            page: {
              from: ['Claude', 'on your MacBook'],
              title: 'Fixing the colour profile',
              text: ['Found it. The resize step makes a new image and leaves the profile behind.'],
              facts: [
                ['Read the plan and 2 decisions', '14:31'],
                ['Changed exporter/profile.swift', '14:38'],
                ['Tests', '31 of 31'],
                ...(aiPermissions ? [['Delete things', 'Asks you first', true] as Fact] : []),
              ],
            },
          },
          {
            id: 'codex',
            face: BOT,
            name: 'Codex',
            more: 'Testing Retina exports',
            page: {
              from: ['Codex', 'on your studio PC'],
              title: 'Testing Retina exports',
              text: ['Edge sampling is done. The sizes wait for your answer.'],
              facts: [
                ['Finished CLP-51', '13:40'],
                ['Asked which sizes to export', '14:20', true],
              ],
            },
          },
          {
            id: 'chatgpt',
            face: BOT,
            name: 'ChatGPT',
            more: 'Here an hour ago',
            page: {
              from: ['ChatGPT', 'on your phone'],
              title: 'Nothing right now',
              text: ['It read your launch post on the train, and saved three ideas for the title.'],
              facts: [['Ideas for the title', 'Doc, 13:05']],
            },
          },
        ],
      },
    ],
  },
});
