import { answerAsk, type UiDatabaseSnapshot } from '@/components/intelligent-ui';
import type { AskArgs, AskReply } from '../live';

/**
 * `uiData:ask` as the core answers it, over databases a test holds: the preview's own engine, which the core's answers
 * are checked against. One reply object per question until the databases change, as the client hands them out.
 */
export function coreAnswers(databases: UiDatabaseSnapshot[]) {
  const held = new Map<string, AskReply>();
  return (args: AskArgs): AskReply => {
    const key = JSON.stringify(args);
    let reply = held.get(key);
    if (!reply) {
      const found = (id: string) => databases.find((d) => d.id === id);
      const ctx = { today: args.today, timeZone: args.timeZone, locale: 'en-IN' as const };
      reply = {
        databases: Object.fromEntries(
          args.asks.map(({ databaseId: id }) => {
            const db = found(id);
            return [id, db ? { name: db.name, properties: db.properties, rows: db.rows.length } : null];
          }),
        ),
        labels: {},
        answers: args.asks.map((ask) => {
          const db = found(ask.databaseId);
          return (db && answerAsk(db, ask, ctx)) ?? null;
        }),
      };
      held.set(key, reply);
    }
    return reply;
  };
}
