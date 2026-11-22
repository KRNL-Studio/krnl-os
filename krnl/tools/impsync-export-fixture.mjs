// Run with the local verify backend. All people and attachments are fixture data.
import { createHash } from 'node:crypto';
import fs from 'node:fs';

const privateName = 'Private roadmap';
const publicIssue = 'Shared release schedule';
const privatePage = 'Private launch notes';
const databaseName = 'Release checklist';

async function writePage(rpc, docId, markdown) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rpc('action', 'docs:write', { docId, markdown, mode: 'append' });
      return;
    } catch (error) {
      if (attempt === 59 || !error.message.includes('Document is being initialized')) throw error;
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }
}

export default async ({ rpc, person, state }) => {
  const out = process.env.IMPSYNC_FIXTURE_OUT;
  if (!out) throw new Error('IMPSYNC_FIXTURE_OUT must name the fixture metadata file');
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Imported sync fixture' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Release' });
  const people = [await person('writer'), await person('reviewer')];
  for (const author of people) {
    const code = await rpc('mutation', 'rooms:createCode', {
      workspaceId, projectId, role: 'member',
      perms: { chat: 'edit', issues: 'edit', docs: 'edit', boards: 'edit', agents: 'none' },
    });
    await author.rpc('mutation', 'rooms:enter', { code: code.display });
  }
  const owner = await rpc('query', 'users:me');
  const records = await Promise.all(people.map(author => author.rpc('query', 'users:me')));
  const members = await rpc('query', 'members:list', { workspaceId });
  const memberId = user => members.find(({ member }) => member.userId === user._id).member._id;
  const issue = await people[0].rpc('mutation', 'issues:create', {
    projectId, title: publicIssue, status: 'todo', priority: 2, assigneeId: memberId(records[1]),
  });
  await people[1].rpc('mutation', 'issues:comment', { issueId: issue.id, body: 'Review note from the second person' });
  const historicalMember = memberId(records[0]);
  const historicalMention = `<@${historicalMember}>, please check the release notes`;
  await rpc('mutation', 'issues:comment', { issueId: issue.id, body: historicalMention });
  const folderId = await rpc('mutation', 'folders:create', { projectId, name: privateName });
  await rpc('mutation', 'folders:setAccess', { folderId, members: [memberId(owner)] });
  const privateDoc = await rpc('mutation', 'docs:create', { workspaceId, projectId, folderId, title: privatePage });
  const publicDoc = await rpc('mutation', 'docs:create', { workspaceId, projectId, title: 'Shared release notes' });
  const publicContent = 'Public rollout instructions.';
  const privateContent = 'Internal rollout details.';
  await writePage(rpc, publicDoc, publicContent);
  await writePage(rpc, privateDoc, privateContent);
  const databaseId = await rpc('mutation', 'databases:create', { workspaceId, projectId, name: databaseName });
  await rpc('mutation', 'databases:rowsAdd', { databaseId, rows: [{ title: 'Schedule' }, { title: 'Publish' }] });
  const boardId = await rpc('mutation', 'boards:create', { workspaceId, projectId, name: 'Release board' });
  const route = new URL(await rpc('mutation', 'boards:uploadUrl', { boardId }));
  const bytes = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64');
  const upload = await fetch(`${state.url}${route.pathname}${route.search}`, {
    method: 'POST', headers: { 'content-type': 'image/png' }, body: bytes,
  });
  if (!upload.ok) throw new Error(`fixture upload failed with HTTP ${upload.status}`);
  const { storageId } = await upload.json();
  await rpc('mutation', 'boards:addMedia', { boardId, name: createHash('sha256').update(bytes).digest('hex') + '.png', storageId });
  fs.writeFileSync(out, JSON.stringify({
    workspaceId, schema: state.schema, ownerEmail: owner.email, projectId, issue: issue.id, privateDoc, publicDoc,
    folderId, databaseId, boardId, storageId, historicalMember, historicalMention, publicContent, privateContent,
  }));
};
