import { currentStatus } from "./state.ts";
import type { Incident } from "./state.ts";

export type PublicStatus = {
  stale: boolean;
  lastCheckedAt: string | null;
  targets: {
    name: string;
    status: ReturnType<typeof currentStatus> | "stale";
    responseMs: number | null;
  }[];
  incidents: (Omit<Incident, "startedAt" | "resolvedAt"> & {
    name: string;
    startedAt: string;
    resolvedAt: string | null;
  })[];
};

const label = {
  pending: "Awaiting first check",
  operational: "Operational",
  investigating: "Investigating",
  outage: "Outage",
  stale: "Stale",
};

function escape(value: string) {
  return value.replaceAll("&", "&amp;").replaceAll("<", "&lt;").replaceAll(">", "&gt;");
}

function time(value: string) {
  const display = value.replace("T", " ").slice(0, 16);
  return `<time datetime="${value}">${display} UTC</time>`;
}

export function renderPage({ stale, lastCheckedAt, targets, incidents }: PublicStatus) {
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>KRNL OS status</title>
<style>
  :root { color-scheme: light dark; }
  body { font: 1rem/1.55 system-ui, sans-serif; margin: 2.5rem auto; max-width: 40rem; padding: 0 1rem; }
  h1, h2 { line-height: 1.2; }
  h2 { margin-top: 2rem; }
  ul, ol { padding-inline-start: 1.5rem; }
  li { margin-block: 0.6rem; overflow-wrap: anywhere; }
</style>
</head>
<body>
<main>
<h1>KRNL OS status</h1>
<p>Last check: ${lastCheckedAt ? time(lastCheckedAt) : "Awaiting first check"}</p>
${stale ? "<p><strong>Monitoring is stale.</strong> No check has completed in the past 10 minutes.</p>" : ""}
<section aria-labelledby="services">
<h2 id="services">Services</h2>
<ul>${targets.map(({ name, status, responseMs }) =>
    `<li><strong>${escape(name)}</strong> · ${label[status]}${responseMs === null ? "" : ` · ${responseMs} ms`}</li>`).join("")}</ul>
</section>
<section aria-labelledby="incidents">
<h2 id="incidents">Recent incidents</h2>
${incidents.length ? `<ol>${incidents.map(({ name, startedAt, resolvedAt, reason }) =>
    `<li><strong>${escape(name)}</strong> · ${escape(reason)}<br>
Started ${time(startedAt)}<br>
${resolvedAt ? `Resolved ${time(resolvedAt)}` : "Ongoing"}</li>`).join("")}</ol>` : "<p>No incidents recorded.</p>"}
</section>
</main>
</body>
</html>`;
}
