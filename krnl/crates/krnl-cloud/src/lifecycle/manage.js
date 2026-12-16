// The buttons on /workspaces/{id}/manage (manage.rs). The endpoints do every check; this only calls them
// and says what happened.
const root = document.getElementById('manage');
const base = `/workspaces/${root.dataset.workspace}`;
const csrf = root.dataset.csrf;
// Deleting cancels an export still being made, so the delete button waits while one is.
let exporting = false;

function setDeleteEnabled(enabled) {
  document.querySelector('#delete button').disabled = !enabled;
}

function say(id, text) {
  document.getElementById(id).textContent = text;
}

function signInAgain(id) {
  const status = document.getElementById(id);
  status.textContent = 'Sign in again to confirm, then come back to this page. ';
  const link = document.createElement('a');
  link.href = '/reauth';
  link.textContent = 'Sign in again';
  status.append(link);
}

async function post(path, body) {
  const init = {
    method: 'POST',
    credentials: 'same-origin',
    redirect: 'error',
    headers: { 'X-CSRF-Token': csrf },
  };
  if (body !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  return fetch(base + path, init);
}

const EXPORT_REFUSED = {
  401: 'Your session ended. Sign in again from your workspaces.',
  404: 'This workspace was not found.',
  409: 'This workspace cannot be exported now. It must be set up, and not deleted.',
  429: 'Too many exports for this workspace. Wait for the last one to finish.',
};

function showExport(result) {
  const status = document.getElementById('export-status');
  status.textContent = '';
  const ready = document.createElement('p');
  const link = document.createElement('a');
  link.href = result.download_url;
  link.textContent = 'Download the export';
  ready.append(link, ` (${result.bytes} bytes).`);
  const key = document.createElement('p');
  const code = document.createElement('code');
  code.textContent = result.unlock_key_hex;
  key.append('Unlock key, needed to open it: ', code);
  const sum = document.createElement('p');
  sum.textContent = `SHA-256: ${result.sha256}`;
  status.append(ready, key, sum);
}

async function exportWorkspace() {
  const button = document.getElementById('export');
  button.disabled = true;
  exporting = true;
  setDeleteEnabled(false);
  say('export-status', 'Starting the export…');
  try {
    const started = await post('/export');
    if (!started.ok) {
      say('export-status', EXPORT_REFUSED[started.status] || 'Could not start the export. Try again later.');
      return;
    }
    const { export_id: exportId } = await started.json();
    say('export-status', 'Making the export. This can take a few minutes.');
    for (;;) {
      await new Promise((resolve) => setTimeout(resolve, 3000));
      const polled = await fetch(`${base}/exports/${exportId}`, { credentials: 'same-origin', redirect: 'error' });
      if (!polled.ok) throw new Error();
      const result = await polled.json();
      if (result.status === 'ready') {
        showExport(result);
        return;
      }
      if (result.status !== 'pending') {
        say('export-status', 'The export failed. Try again later, or contact support.');
        return;
      }
    }
  } catch {
    say('export-status', 'Could not check the export. Reload this page to try again.');
  } finally {
    button.disabled = false;
    exporting = false;
    setDeleteEnabled(true);
  }
}

async function deleteWorkspace(event) {
  event.preventDefault();
  const form = event.target;
  if (exporting) {
    say('delete-status', 'Wait for the export to finish, and download it, before deleting.');
    return;
  }
  const confirmSlug = form.elements.confirm_slug.value.trim();
  const exportButton = document.getElementById('export');
  form.querySelector('button').disabled = true;
  exportButton.disabled = true;
  let deleted = false;
  try {
    const response = await post('/delete', { confirm_slug: confirmSlug });
    const body = await response.json().catch(() => ({}));
    if (response.ok) {
      deleted = true;
      form.hidden = true;
      say('delete-status', body.status === 'deleted' ? 'The workspace is deleted.' : 'The workspace is being deleted.');
      return;
    }
    if (response.status === 403 && body.error === 'reauth_required') {
      signInAgain('delete-status');
    } else if (response.status === 400) {
      say('delete-status', 'That is not this workspace\'s address. Type it exactly as shown.');
    } else if (response.status === 409) {
      say('delete-status', 'This workspace cannot be deleted right now. Try again later.');
    } else {
      say('delete-status', 'Could not delete the workspace. Try again later.');
    }
  } catch {
    say('delete-status', 'Could not reach KRNL Cloud. Try again.');
  } finally {
    form.querySelector('button').disabled = false;
    // Export stays off once the workspace is deleted.
    exportButton.disabled = deleted;
  }
}

document.getElementById('export').addEventListener('click', () => void exportWorkspace());
document.getElementById('delete').addEventListener('submit', (event) => void deleteWorkspace(event));
