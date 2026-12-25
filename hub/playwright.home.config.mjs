import { defineConfig } from '@playwright/test';
import screens from './playwright.screens.config.mjs';

/* The home page's screen tests alone (`npm run test:home`). They answer for the site themselves, so nothing here
   starts the app or its core. `npm run test:screens` runs them too, with the rest. */
export default defineConfig({
  ...screens,
  globalSetup: undefined,
  projects: screens.projects.filter(({ name }) => name === 'home'),
});
