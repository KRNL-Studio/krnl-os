// The commit this server is running, for /api/health. A git deployment on Vercel sets
// VERCEL_GIT_COMMIT_SHA; otherwise the build baked one in (scripts/build-commit.mjs). Null when it
// is not known, as in a test or on `npm run dev`.
declare const __BUILD_COMMIT__: string | undefined;

export function deployedCommit(env: Record<string, string | undefined> = process.env): string | null {
  const baked = typeof __BUILD_COMMIT__ === 'string' ? __BUILD_COMMIT__ : '';
  return env.VERCEL_GIT_COMMIT_SHA?.trim() || baked.trim() || null;
}
