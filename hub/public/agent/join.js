// The code is in the fragment, which is never sent to a server or seen by link previews.
const code = decodeURIComponent(location.hash.slice(1)).trim();
const button = document.getElementById('get');
const status = document.getElementById('status');
const out = document.getElementById('out');
if (!code) { button.disabled = true; status.textContent = 'This link has no invite code. Ask for a new agent invite.'; status.className = 'err'; }
button.addEventListener('click', async () => {
  button.disabled = true;
  status.className = '';
  status.textContent = 'Getting your key…';
  try {
    const res = await fetch('/api/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code, device: 'agent' }) });
    const body = await res.json();
    if (!res.ok || !body.result) throw new Error(body.error?.message || 'That code did not work.');
    const r = body.result;
    history.replaceState(null, '', location.pathname);   // the used code leaves the address bar
    status.textContent = `You are "${r.agent}" in ${r.workspace}. Save the key now; it is not shown again.`;
    out.hidden = false;
    out.textContent = [
      `Key: ${r.key}`,
      '',
      `MCP server: ${r.mcp.url}`,
      `Header: Authorization: Bearer ${r.key}`,
      `Header: X-Atlas-Agent: ${r.agent}`,
      '',
      `HTTP API: POST ${r.api.url}`,
      `Header: Authorization: Bearer ${r.key}`,
      `Body: ${JSON.stringify(r.api.body)}`,
      '',
      r.next,
    ].join('\n');
  } catch (e) {
    status.className = 'err';
    status.textContent = e.message;
    button.disabled = false;
  }
});
