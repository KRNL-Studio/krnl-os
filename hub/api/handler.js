// Vercel's entry for everything under /api (vercel.json rewrites /api/* here).
// The backend is bundled into ./_server.mjs by `npm run build` (scripts/build-server.mjs).
import { waitUntil } from '@vercel/functions';
import { handle } from './_server.mjs';

const run = (req) => handle(req, { waitUntil });
export const GET = run;
export const POST = run;
export const PUT = run;
export const DELETE = run;
// Only a missing file answers HEAD; the server refuses it everywhere else (server/handler.ts).
export const HEAD = run;
export const OPTIONS = () => new Response(null, { status: 204 });
