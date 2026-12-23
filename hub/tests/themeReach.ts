import { dark, light, shipped } from '../src/theme/builtins';
import type { Theme } from '../src/theme/contract';

const mixed = shipped.themes.find((t) => t.id === 'mixed') ?? {
  ...light,
  id: 'mixed',
  name: 'Mixed',
  values: { ...light.values, frame: dark.values.frame },
};

export const loud: Theme = structuredClone(light);
loud.id = 'loud';
loud.name = 'Loud';
loud.values.shape = { small: 0, control: 0, card: 0, panel: 0 };
Object.assign(loud.values.type, { sans: 'Geist Mono', mono: 'Geist', caption: 13, control: 14 });
for (const key of ['frame', 'page'] as const) {
  const { surfaces, text, actions, controls, feedback, data } = loud.values[key];
  const frame = key === 'frame';
  Object.assign(surfaces, {
    bg: frame ? '#71f49d' : '#ffbddd',
    card: frame ? '#90ffa9' : '#ffdeef',
    raised: frame ? '#5cec90' : '#ffa5d0',
    floating: '#fff2a5',
    soft: frame ? '#58ed82' : '#ff9dc6',
    highlight: '#fff398',
    texture: '#390069',
  });
  Object.assign(text, {
    fg: '#30004c',
    secondary: '#591053',
    muted: '#602160',
    faint: '#753672',
    selection: '#e5f74b',
  });
  Object.assign(controls, { focus: '#5600a9', hover: '#f8e179', selected: '#fff878', subtle: '#ffd688' });
  Object.assign(actions, { accent: '#5500cb', attention: '#6600bb' });
  Object.assign(feedback, { info: '#78ecfc', infoInk: '#340061', warning: '#faff69', positive: '#adff9a' });
  Object.assign(data, {
    communication: '#76007b',
    work: '#1800ad',
    knowledge: '#006257',
    planning: '#97004b',
    series1: '#720099',
    series2: '#006257',
    identityLightness: 0.4,
    identityChroma: 0.06,
  });
}
export const reachThemes = { mixed, light, dark, loud };
