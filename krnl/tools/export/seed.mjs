// The export test's data (KOB-190), as a verify journey: something of everything in the seeded workspace
// "Verify", and in a second one, "Other", made through the API a person's actions use. Writes the two
// workspace ids to $EXPORT_SEED_OUT. Run by krnl/tools/export/test.sh.
import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';

// A 1 pixel PNG. Bytes after its end are ignored by a viewer, so each upload is a file of its own.
const PIXEL = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');

export default async ({ state, rpc }) => {
  const out = process.env.EXPORT_SEED_OUT;
  if (!out) throw new Error('set EXPORT_SEED_OUT to the file the workspace ids go to');

  const upload = async (boardId, bytes) => {
    const link = new URL(await rpc('mutation', 'boards:uploadUrl', { boardId }));
    const res = await fetch(`${state.url}${link.pathname}${link.search}`, { method: 'POST', headers: { 'content-type': 'image/png' }, body: bytes });
    const body = await res.text();
    const { storageId } = res.ok ? JSON.parse(body) : {};
    if (!storageId) throw new Error(`upload refused (${res.status}): ${body}`);
    await rpc('mutation', 'boards:addMedia', { boardId, name: `${createHash('sha256').update(bytes).digest('hex')}.png`, storageId });
  };

  // A page just made is still being set up for a moment, and says so: try again, as the editor does.
  const write = async (docId, markdown) => {
    for (let tries = 0; ; tries++) {
      const current = await rpc('query', 'docs:get', { docId });
      // A page that was never written has no revision to replace yet.
      const args = current.doc.revision === undefined ? { docId, markdown, mode: 'append' } : { docId, markdown, expectedRevision: current.doc.revision };
      try {
        return await rpc('action', 'docs:write', args);
      } catch (e) {
        if (tries >= 20 || !String(e.message).includes('being initialized')) throw e;
        await new Promise((r) => setTimeout(r, 500));
      }
    }
  };

  const fill = async (label, { workspaceId, projectId, channelId, issueId, docId, boardId }) => {
    await write(docId, `# ${label} plan\n\nEXPORTCHECK-${label}\n\n- one\n- two\n`);
    await rpc('mutation', 'docs:create', { workspaceId, projectId, parentId: docId, title: `${label} child page` });
    // Folders hang off a project by two fields (workspace and project): the walk's two-field link.
    const folderId = await rpc('mutation', 'folders:create', { projectId, name: `${label} plans` });
    const inner = await rpc('mutation', 'folders:create', { projectId, parentId: folderId, name: `${label} old plans` });
    await rpc('mutation', 'docs:create', { workspaceId, projectId, folderId: inner, title: `${label} filed page` });
    await rpc('mutation', 'issues:comment', { issueId, body: `EXPORTCHECK-${label}-COMMENT` });
    for (let i = 0; i < 5; i++) await rpc('mutation', 'messages:send', { channelId, body: `EXPORTCHECK-${label} message ${i}` });
    // Its token hash never leaves the server: the test looks for it in the export.
    await rpc('mutation', 'keys:create', { workspaceId, label: `${label} device` });
    await upload(boardId, Buffer.concat([PIXEL, randomBytes(8)]));
    // Bigger than one line of the export holds (3 MiB), so its bytes span two.
    await upload(boardId, Buffer.concat([PIXEL, randomBytes(3.5 * 1024 * 1024)]));
    const databaseId = await rpc('mutation', 'databases:create', { workspaceId, projectId, name: `${label} table` });
    await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Venue' }, { title: 'Catering' }] });
  };

  await fill('VERIFY', state.ids);

  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Other' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Elsewhere' });
  const other = {
    workspaceId,
    projectId,
    channelId: await rpc('mutation', 'channels:create', { workspaceId, projectId, name: 'elsewhere' }),
    issueId: (await rpc('mutation', 'issues:create', { projectId, title: 'Something elsewhere', status: 'todo', priority: 3 })).id,
    docId: await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Elsewhere plan' }),
    boardId: await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Elsewhere map' }),
  };
  await fill('OTHER', other);

  fs.writeFileSync(out, JSON.stringify({ verify: state.ids.workspaceId, other: workspaceId, schema: state.schema }));
};
