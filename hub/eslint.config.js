import { defineConfig } from 'eslint/config';
import js from '@eslint/js';
import globals from 'globals';
import reactHooks from 'eslint-plugin-react-hooks';
import reactRefresh from 'eslint-plugin-react-refresh';
import tseslint from 'typescript-eslint';
import convexPlugin from '@convex-dev/eslint-plugin';
import atlas from './eslint/atlas.js';

/*
 * Folders under src/ that a wave 3 screen has moved to the new primitives. Each wave 3 change adds its own here, and
 * from then on the overhaul's rules hold there. Wave 5 turns them on everywhere and empties this list.
 */
const MIGRATED = ['inbox', 'issues', 'docs', 'knowledge', 'folders', 'chat', 'components/intelligent-ui', 'rules', 'export', 'agents', 'devmode', 'history', 'boards', 'releases', 'productDocs', 'github'];
/** Single files a wave 3 change has moved, where the rest of their folder belongs to someone else. */
const MIGRATED_FILES = [
  'src/pages/Settings*.tsx',
  'src/pages/Project.tsx',
  'src/pages/ProjectArchive.tsx',
  'src/pages/ProjectSettings.tsx',
  'src/pages/projectTools.ts',
  'src/shell/InviteDialog.tsx',
  'src/shell/NewProjectDialog.tsx',
  'src/shell/PermsEditor.tsx',
  'src/shell/ColourPicker.tsx',
  // S10 signed out and first run.
  'src/pages/{Welcome,TermsGate,SignIn,Join,AccountClosing,Legal}.tsx',
  'src/shell/{AuthFrame,LegalLinks}.tsx',
  'src/homes/{AddHomeDialog,ManageHomesDialog}.tsx',
  'desktop/authkit.tsx',
];
/** Files in a migrated folder that another wave 3 change owns and moves later, or that are not React at all (dev
 *  mode's embed runs in plain DOM inside someone else's site). */
const NOT_YET = ['src/docs/databaseBlock.tsx', 'src/folders/SidebarFolders.tsx', 'src/devmode/embed/**'];

const OVERHAUL_RULES = {
  'atlas/class-discipline': 'error',
  'atlas/no-primary-fill': 'error',
  'atlas/no-interactive-title': 'error',
  'atlas/no-raw-controls': 'error',
  'atlas/no-loading-text': 'error',
  'atlas/attention-variant': 'error',
  'atlas/no-old-names': 'error',
};

export default defineConfig([
  {
    ignores: [
      'dist',
      'api/_server.mjs',
      'eslint.config.js',
      'convex/_generated',
      'postcss.config.js',
      'tailwind.config.js',
      'vite.config.ts',
      'vite.preview.config.ts',
      'vite.verify.config.ts',
      'vitest.config.ts',
      'tests/**',
    ],
  },
  {
    extends: [js.configs.recommended, ...tseslint.configs.recommendedTypeChecked],
    files: ['**/*.{ts,tsx}'],
    languageOptions: {
      ecmaVersion: 2020,
      globals: {
        ...globals.browser,
        ...globals.node,
      },
      parserOptions: {
        project: ['./tsconfig.node.json', './tsconfig.app.json', './tsconfig.server.json'],
      },
    },
    plugins: {
      'react-hooks': reactHooks,
      'react-refresh': reactRefresh,
    },
    rules: {
      ...reactHooks.configs.recommended.rules,
      // These two come from the React Compiler rules, and Atlas does not use
      // the compiler. Warn so they stay visible without failing CI.
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/purity': 'warn',
      'react-refresh/only-export-components': ['warn', { allowConstantExport: true }],
      // All of these overrides ease getting into
      // TypeScript, and can be removed for stricter
      // linting down the line.

      // Only warn on unused variables, and ignore variables starting with `_`
      '@typescript-eslint/no-unused-vars': ['warn', { varsIgnorePattern: '^_', argsIgnorePattern: '^_' }],

      // Allow escaping the compiler
      '@typescript-eslint/ban-ts-comment': 'error',

      // Allow explicit `any`s
      '@typescript-eslint/no-explicit-any': 'off',

      // START: Allow implicit `any`s
      '@typescript-eslint/no-unsafe-argument': 'off',
      '@typescript-eslint/no-unsafe-assignment': 'off',
      '@typescript-eslint/no-unsafe-call': 'off',
      '@typescript-eslint/no-unsafe-member-access': 'off',
      '@typescript-eslint/no-unsafe-return': 'off',
      // END: Allow implicit `any`s

      // Allow async functions without await
      // for consistency (esp. Convex `handler`s)
      '@typescript-eslint/require-await': 'off',

      // Let event handlers such as onClick be async; React ignores what they return
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],

      // React Router's navigate returns a promise that nothing needs to wait for
      '@typescript-eslint/no-floating-promises': [
        'error',
        { allowForKnownSafeCalls: [{ from: 'package', package: 'react-router', name: 'NavigateFunction' }] },
      ],
    },
  },
  ...convexPlugin.configs.recommended,
  {
    files: ['convex/**/*.ts'],
    languageOptions: { parser: tseslint.parser },
    plugins: { atlas },
    rules: {
      'atlas/filter-after-limit': 'error',
      // These functions run on Node in Atlas's own engine, not on Convex: settings come from process.env.
      '@convex-dev/no-process-env': 'off',
      // A prefix index is not redundant here: it orders by _creationTime after its fields, which the
      // longer index does not, and the engine builds each one as its own Postgres index.
      '@convex-dev/no-duplicate-indexes': 'off',
    },
  },
  {
    files: ['src/**/*.{ts,tsx}'],
    plugins: { atlas },
    rules: {
      'atlas/enter-while-composing': 'error',
      'atlas/no-smooth-scroll': 'error',
      'atlas/type-scale': 'error',
      'atlas/token-colours': 'error',
      'atlas/system-select': 'error',
      'atlas/system-dialog': 'error',
      // window.confirm, alert and prompt block the page and cannot be styled: use confirmAction (src/lib/confirm.ts).
      'no-alert': 'error',
    },
  },
  // The landing page is its own always-light look with its own palette and display sizes (src/pages/landing/landing.css).
  {
    files: ['src/pages/Landing.tsx', 'src/pages/landing/**/*.{ts,tsx}'],
    rules: { 'atlas/type-scale': 'off', 'atlas/token-colours': 'off', 'atlas/system-select': 'off', 'atlas/system-dialog': 'off' },
  },
  // Dev mode's panel runs inside someone else's site, in plain DOM with no React and none of the primitives.
  { files: ['src/devmode/embed/**/*.ts'], rules: { 'atlas/system-select': 'off', 'atlas/system-dialog': 'off' } },
  // The one place that may say 'smooth': it checks prefers-reduced-motion first.
  { files: ['src/lib/motion.ts'], rules: { 'atlas/no-smooth-scroll': 'off' } },
  // Tests may read a fixed window and pick from it: they are not listings anyone sees.
  { files: ['convex/**/*.test.ts'], rules: { 'atlas/filter-after-limit': 'off' } },
  // The overhaul's rules, on for every folder a wave 3 screen has migrated (docs/design/kernel-ui-spec.md 8).
  ...(MIGRATED.length ? [{ files: [...MIGRATED.map((f) => `src/${f}/**/*.{ts,tsx}`), ...MIGRATED_FILES], ignores: NOT_YET, plugins: { atlas }, rules: OVERHAUL_RULES }] : []),
  // Screens where something waits on the viewer may show the one orange answer button (spec 2.4).
  { files: ['src/inbox/Rows.tsx', 'src/agents/AgentsPage.tsx'], rules: { 'atlas/attention-variant': 'off' } },
  // The primitives gallery is written to them from the start, raw controls aside (it shows the primitives' own parts).
  { files: ['preview/gallery/**/*.{ts,tsx}'], plugins: { atlas }, rules: { ...OVERHAUL_RULES, 'atlas/no-raw-controls': 'off', 'atlas/attention-variant': 'off', 'atlas/no-old-names': 'off' } },
]);
