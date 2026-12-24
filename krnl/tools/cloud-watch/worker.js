// Asks from outside, every two minutes, whether KRNL Cloud and our sites answer. It mails the operator when one
// stays down and when it is back (docs/cloud-deploy.md, "The outside check").
const PLACES = [
  { name: 'The KRNL Cloud dashboard', url: 'https://app.krnlcloud.app/healthz' },
  { name: 'The KRNL Cloud site', url: 'https://krnlcloud.app/', words: 'KRNL OS, run for you' },
  { name: 'Our own workspace', url: 'https://krnl.krnlcloud.app/api/health' },
  { name: 'The KRNL OS site', url: 'https://os.krnl.studio/', words: 'The centre of all your work' },
];
/** Checks in a row. A release restarts the dashboard, which is over before the third. */
const SURE = 3;
const PATIENCE = 15_000;

/** What is wrong with it, or nothing. */
async function wrong({ url, words }) {
  try {
    const answer = await fetch(url, { signal: AbortSignal.timeout(PATIENCE), headers: { 'user-agent': 'krnl-cloud-watch' } });
    const page = await answer.text();
    if (!answer.ok) return `answered ${answer.status}`;
    if (words && !page.includes(words)) return `answered without the words "${words}"`;
  } catch {
    return 'did not answer';
  }
}

const clock = (at) => `${new Date(at).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
const minutes = (from, to) => Math.max(1, Math.round((to - from) / 60_000));

export class Watch {
  constructor({ storage }, env) {
    this.storage = storage;
    this.env = env;
  }

  /** One check. `down` keeps, for each address, since when, how often in a row and whether the operator knows. */
  async fetch(request) {
    const now = Number(new URL(request.url).searchParams.get('at'));
    const before = (await this.storage.get('down')) ?? {};
    const found = await Promise.all(PLACES.map(wrong));
    const after = {};
    const lines = [];
    const news = { Down: [], Back: [] };
    PLACES.forEach(({ name, url }, i) => {
      const was = before[url];
      if (found[i]) {
        const down = { since: was?.since ?? now, times: (was?.times ?? 0) + 1, told: was?.told ?? false };
        after[url] = down;
        if (down.told || down.times < SURE) return;
        news.Down.push(name);
        lines.push(`${name} has been down since ${clock(down.since)}. It ${found[i]}.\n${url}`);
      } else if (was?.told) {
        news.Back.push(name);
        lines.push(`${name} is answering again after ${minutes(was.since, now)} minutes.\n${url}`);
      }
    });
    if (lines.length) {
      const subject = Object.entries(news).filter(([, names]) => names.length).map(([word, names]) => `${word}: ${names.join(', ')}`).join('. ');
      // Until the mail is accepted nobody knows, so the next check says it again.
      if (!(await this.mail(subject, lines.join('\n\n')))) return new Response('the mail was not accepted', { status: 502 });
      for (const down of Object.values(after)) down.told ||= down.times >= SURE;
    }
    await this.storage.put('down', after);
    return new Response(JSON.stringify(after));
  }

  async mail(subject, text) {
    const answer = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      signal: AbortSignal.timeout(PATIENCE),
      headers: { authorization: `Bearer ${this.env.KRNL_CLOUD_RESEND_API_KEY}`, 'content-type': 'application/json' },
      body: JSON.stringify({ from: 'KRNL Cloud <support@krnl.studio>', to: [this.env.TO], subject, text }),
    }).catch((error) => ({ ok: false, status: error.name }));
    if (!answer.ok) console.error(`Resend answered ${answer.status}`);
    return answer.ok;
  }
}

export default {
  async scheduled({ scheduledTime }, env) {
    const watch = env.WATCH.get(env.WATCH.idFromName('watch'));
    const answer = await watch.fetch(`https://watch/?at=${scheduledTime}`);
    console.log(await answer.text());
  },
};
