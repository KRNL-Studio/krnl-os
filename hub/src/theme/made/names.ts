/* What the roles of a theme are called where someone sets them by hand, and the names their own CSS can use. */

export const GROUPS: { name: string; roles: [role: string, name: string][] }[] = [
  {
    name: 'Grounds',
    roles: [
      ['surfaces.bg', 'Ground'],
      ['surfaces.card', 'Cards'],
      ['surfaces.raised', 'Raised things'],
      ['surfaces.floating', 'Menus and windows'],
      ['surfaces.soft', 'Soft fill'],
      ['surfaces.highlight', 'Highlight'],
    ],
  },
  {
    name: 'Words',
    roles: [
      ['text.fg', 'Words'],
      ['text.secondary', 'Quieter words'],
      ['text.muted', 'Small print'],
      ['text.faint', 'Icons and hints'],
      ['text.inverted', 'Words on a filled button'],
      ['text.selection', 'Selected words'],
    ],
  },
  {
    name: 'Buttons and links',
    roles: [
      ['actions.attention', 'Filled buttons'],
      ['actions.accent', 'Links'],
      ['actions.accentHover', 'Links under the pointer'],
      ['actions.strong', 'Strong marks'],
      ['actions.accentSoft', 'Soft mark'],
      ['actions.accentTint', 'Deeper mark'],
      ['actions.accentInk', 'Words on a mark'],
      ['actions.brand', 'Brand'],
    ],
  },
  {
    name: 'Lines and states',
    roles: [
      ['controls.line', 'Lines'],
      ['controls.border', 'Edges'],
      ['controls.input', 'Edges of fields'],
      ['controls.outline', 'Outlines'],
      ['controls.divider', 'Dividers'],
      ['controls.focus', 'Focus, and the full stop'],
      ['controls.hover', 'Under the pointer'],
      ['controls.selected', 'Selected'],
      ['controls.pressed', 'Pressed'],
      ['controls.subtle', 'Quiet fill'],
      ['controls.wash', 'Faintest fill'],
    ],
  },
  {
    name: 'Good and bad news',
    roles: [
      ['feedback.danger', 'Danger'],
      ['feedback.dangerInk', 'Words for danger'],
      ['feedback.positive', 'Done'],
      ['feedback.positiveInk', 'Words for done'],
      ['feedback.warning', 'Warning'],
      ['feedback.warningInk', 'Words for a warning'],
      ['feedback.info', 'Info'],
      ['feedback.infoInk', 'Words for info'],
      ['feedback.review', 'Review'],
      ['feedback.reviewInk', 'Words for review'],
    ],
  },
  {
    name: 'Tables and charts',
    roles: [
      ['data.series1', 'Chart 1'],
      ['data.series2', 'Chart 2'],
      ['data.series3', 'Chart 3'],
      ['data.series4', 'Chart 4'],
      ['data.series5', 'Chart 5'],
      ['data.category1', 'Label 1'],
      ['data.category1Ink', 'Words on label 1'],
      ['data.category2', 'Label 2'],
      ['data.category2Ink', 'Words on label 2'],
      ['data.category3', 'Label 3'],
      ['data.category3Ink', 'Words on label 3'],
      ['data.communication', 'Chat'],
      ['data.work', 'Issues'],
      ['data.knowledge', 'Knowledge'],
      ['data.planning', 'Boards'],
      ['data.agent', 'AIs'],
      ['data.system', 'Inbox'],
    ],
  },
];

/** The variables worth knowing, in the order they are looked for. */
export const VARIABLES: { name: string; vars: string[] }[] = [
  { name: 'Grounds', vars: ['--background', '--card', '--popover', '--muted', '--accent', '--sidebar'] },
  { name: 'Words', vars: ['--foreground', '--muted-foreground', '--subtle-foreground', '--faint-foreground'] },
  { name: 'Lines', vars: ['--border', '--border-strong', '--input', '--ring'] },
  { name: 'Buttons', vars: ['--primary-fill', '--primary-foreground', '--fill-hover', '--fill-selected', '--fill-pressed'] },
  { name: 'News', vars: ['--success-fg', '--success-bg', '--warning-fg', '--warning-bg', '--danger-fg', '--danger-bg', '--info-fg', '--info-bg'] },
  { name: 'Charts', vars: ['--chart-1', '--chart-2', '--chart-3', '--chart-4', '--chart-5'] },
  { name: 'Letters', vars: ['--font-sans', '--font-heading', '--font-mono', '--text-xs', '--text-sm', '--text-base', '--text-md', '--text-xl'] },
  { name: 'Corners and space', vars: ['--radius-sm', '--radius-md', '--radius-lg', '--radius-2xl', '--space-small', '--space-medium', '--space-large'] },
  { name: 'Movement', vars: ['--dur-fast', '--dur-base', '--dur-slow', '--ease-out'] },
];
/** Things to begin a rule with. */
export const PLACES = ['[data-slot="button"]', '[data-slot="card"]', '[data-slot="input"]', '[data-surface="frame"]', '[data-surface="page"]', 'h1'];
