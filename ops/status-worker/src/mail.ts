import { abortable, withTimeout } from "./deadline.ts";
import type { Notice } from "./state.ts";

const DAY = 86_400_000;
const DAILY_CAP = 20;
const FIRST_RETRY_MS = 120_000;
const MAX_RETRY_MS = 16 * 60_000;

export type MailBindings = {
  ALERT_FROM: string;
  ALERT_TO: string;
  RESEND_API_KEY: string;
};

type Summary = { latest: string; counts: Record<Notice["kind"], number> };
export type MailState = {
  pending: Record<string, Summary>;
  revision: number;
  utcDay: number;
  attempts: number;
  retryAt: number;
  retryDelay: number;
};

export function newMailState(): MailState {
  return { pending: {}, revision: 0, utcDay: -1, attempts: 0, retryAt: 0, retryDelay: FIRST_RETRY_MS };
}

export function queueNotice(mail: MailState, id: string, notice: Notice, scheduledAt: number) {
  const counts = Object.hasOwn(mail.pending, id)
    ? mail.pending[id].counts
    : { down: 0, reminder: 0, recovery: 0 };
  counts[notice.kind]++;
  mail.pending[id] = { latest: notice.text, counts };
  mail.revision = scheduledAt;
}

export function reserveMail(mail: MailState, now: number) {
  if (now < mail.retryAt || !Object.keys(mail.pending).length) return false;
  const utcDay = Math.floor(now / DAY);
  if (utcDay < mail.utcDay) return false;
  if (utcDay > mail.utcDay) {
    mail.utcDay = utcDay;
    mail.attempts = 0;
  }
  if (mail.attempts >= DAILY_CAP) return false;
  mail.attempts++;
  mail.retryAt = now + mail.retryDelay;
  mail.retryDelay = Math.min(mail.retryDelay * 2, MAX_RETRY_MS);
  return true;
}

export function confirmMail(mail: MailState) {
  mail.pending = {};
  mail.retryAt = 0;
  mail.retryDelay = FIRST_RETRY_MS;
}

export function sendMail(env: MailBindings, mail: MailState, request: typeof fetch, deadline: AbortSignal) {
  const text = Object.values(mail.pending).map(({ latest, counts }) => {
    const { down, reminder, recovery } = counts;
    if (down + reminder + recovery === 1) return latest;
    return `${latest} Pending summary: ${down} outage(s), ${recovery} recovery event(s), ${reminder} reminder(s).`;
  }).join("\n");
  return withTimeout(5_000, async (signal) => {
    try {
      if (Math.floor(Date.now() / DAY) !== mail.utcDay) return false;
      const response = await abortable(signal, () => request("https://api.resend.com/emails", {
        method: "POST",
        redirect: "error",
        signal,
        headers: {
          Authorization: `Bearer ${env.RESEND_API_KEY}`,
          "Content-Type": "application/json",
          "Idempotency-Key": `krnl-status/${mail.revision}`,
        },
        body: JSON.stringify({
          from: env.ALERT_FROM,
          to: [env.ALERT_TO],
          subject: "KRNL OS status alert",
          text,
        }),
      }));
      void response.body?.cancel().catch(() => {});
      return response.ok;
    } catch {
      return false;
    }
  }, deadline);
}
