import plugin from 'tailwindcss/plugin';
import { light, dark } from './builtins';
import { rules } from './variables';

// CSS-only consumers, including embeds, still follow the dark class.
export default plugin((api) => {
  api.addBase(rules(light));
  api.addBase(rules(dark));
});
