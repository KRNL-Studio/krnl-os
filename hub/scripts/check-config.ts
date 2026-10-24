// Is production configured? Stops a deploy that would ship a server people cannot use.
//   npx tsx scripts/check-config.ts                      the variables in this shell (before a deploy)
//   npx tsx scripts/check-config.ts --live <site url>    the running site's own answer (after a deploy)
// Both print each problem as one plain sentence and exit 1 if there is any. See server/configCheck.ts.
import { checkConfig } from '../server/configCheck';

const live = process.argv.indexOf('--live');
let problems: string[];
if (live === -1) {
  problems = await checkConfig(process.env);
  if (problems.length) {
    console.error('\nProduction is not configured, so nothing was deployed. Fix this first:');
    for (const problem of problems) console.error(`  - ${problem}`);
    console.error(
      '\nThese are read from this shell, which the vault fills: vault inject Atlas .env.deploy --format shell && . ./.env.deploy && rm .env.deploy\nA variable that is already set on Vercel but missing here has to be added to the vault project Atlas as well (docs/go-live.md, Deploy).',
    );
    process.exit(1);
  }
} else {
  const site = process.argv[live + 1];
  if (!site || !process.env.CRON_SECRET) {
    console.error('Usage: CRON_SECRET=... npx tsx scripts/check-config.ts --live https://os.krnl.studio');
    process.exit(1);
  }
  try {
    const res = await fetch(new URL('/api/health?deep=1', site), {
      headers: { authorization: `Bearer ${process.env.CRON_SECRET}` },
      signal: AbortSignal.timeout(30_000),
    });
    const body = (await res.json().catch(() => null)) as { config?: string[]; error?: string } | null;
    problems = Array.isArray(body?.config)
      ? body.config
      : [
          `${site} would not give its configuration (${res.status} ${body?.error ?? 'no reason given'}). Is CRON_SECRET the one the site uses?`,
        ];
  } catch {
    problems = [`${site} did not answer.`];
  }
  if (problems.length) console.error(`\n${site} is running with a problem:`);
}
for (const problem of problems) console.error(`  - ${problem}`);
if (problems.length) process.exit(1);
console.log(live === -1 ? 'Config check passed.' : 'The running site is configured.');
