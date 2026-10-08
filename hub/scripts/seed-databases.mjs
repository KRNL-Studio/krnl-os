// Retain a deterministic 10k × 25 fixture on loopback test Postgres.
// npm run db:seed:databases; npm run db:seed:databases -- --cleanup db_bench_…
import postgres from 'postgres';
const cleanup = process.argv.indexOf('--cleanup');
if (cleanup >= 0) {
  const schema = process.argv[cleanup + 1];
  if (!/^db_bench_[a-f0-9]{20}$/.test(schema ?? '')) throw new Error('Only a database benchmark schema may be removed');
  const url = process.env.ATLAS_TEST_DATABASE_URL ?? 'postgres://postgres:postgres@127.0.0.1:54329/postgres';
  if (!['127.0.0.1', 'localhost', '[::1]'].includes(new URL(url).hostname))
    throw new Error('Cleanup requires loopback test Postgres');
  const sql = postgres(url, { onnotice: () => {} });
  try {
    await sql.unsafe(`drop schema if exists ${schema} cascade`);
    console.log(`Removed ${schema}`);
  } finally {
    await sql.end();
  }
} else {
  process.argv.push('--seed-only');
  await import('./database-benchmark.mjs');
}
