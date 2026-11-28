async function openWorkspace() {
  const status = document.getElementById('status');
  try {
    const issued = await fetch(location.pathname, {
      method: 'POST',
      credentials: 'same-origin',
      redirect: 'error',
      headers: { 'X-CSRF-Token': document.getElementById('csrf').value },
    });
    if (issued.status === 401) {
      location.assign('/login');
      return;
    }
    if (!issued.ok) throw new Error();
    const { origin, handoff } = await issued.json();
    const signedIn = await fetch(new URL('/auth/session', origin), {
      method: 'POST',
      credentials: 'include',
      redirect: 'error',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ handoff }),
    });
    if (!signedIn.ok) throw new Error();
    location.replace(origin);
  } catch {
    status.textContent = 'Could not open this workspace. Return to your workspaces and try again.';
  }
}

void openWorkspace();
