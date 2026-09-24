# Contributing to Atlas

Thanks for helping improve Atlas. Please open an issue before a large change so
we can agree on the behavior and scope.

## Local setup

Atlas's current web app is in `hub/`. The `legacy/` directory contains the
retired desktop app and sharing service.

1. Install Node.js 22 or newer.
2. Run `cd hub && npm ci`.
3. Run `npx convex dev` and follow the AuthKit setup prompts. This creates your
   own development deployment and a local `.env.local` file.
4. Run `npm run dev` to start the web app.

Keep API keys and deployment credentials out of commits. Use your own Convex
deployment and WorkOS environment for development.

## Before opening a pull request

Run these checks from `hub/`:

```sh
npm run typecheck
npm test
npm run build
```

Include a short description of the change, how you checked its behavior, and
screenshots for visible UI changes. Add focused tests for new backend behavior
and bug fixes. PRs should target `main`.

By submitting a contribution, you agree that it is licensed under the MIT
License in [LICENSE](LICENSE).
