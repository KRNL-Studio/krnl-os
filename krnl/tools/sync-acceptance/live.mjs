// A native tracked-query subscriber. Receive the fixture pass on stdin and never log it.
import { readFileSync } from 'node:fs';

const { port, topic, table, pass, timeout } = JSON.parse(readFileSync(0, 'utf8'));
const ws = new WebSocket(`ws://127.0.0.1:${port}/realtime/v1/websocket`);
const full = `realtime:${topic}`;
const timer = setTimeout(() => process.exit(1), timeout);
ws.onopen = () => ws.send(JSON.stringify(['1', '1', full, 'phx_join', {
  access_token: pass, config: { private: true },
}]));
let joined = false;
ws.onmessage = ({ data }) => {
  const [, ref, seenTopic, event, body] = JSON.parse(data);
  if (seenTopic !== full) return;
  if (ref === '1' && event === 'phx_reply' && body.status === 'ok') {
    joined = true;
    process.stdout.write('joined\n');
  } else if (joined && event === 'broadcast' && body.event === 'changed' && body.payload.tables.includes(table)) {
    clearTimeout(timer);
    process.stdout.write('changed\n', () => process.exit(0));
    ws.close();
  }
};
ws.onerror = () => process.exit(1);
