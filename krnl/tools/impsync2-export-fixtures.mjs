// Two exports from a single isolated hosted backend share the owner's user ID.
import fs from 'node:fs';
import buildFirst from './impsync-export-fixture.mjs';

export default async context => {
  await buildFirst(context);
  const { rpc, state } = context;
  const workspaceId = await rpc('mutation', 'workspaces:create', { name: 'Second imported workspace' });
  const projectId = await rpc('mutation', 'projects:create', { workspaceId, name: 'Second release' });
  const issue = await rpc('mutation', 'issues:create', {
    projectId, title: 'Second archive issue', status: 'todo', priority: 2,
  });
  const owner = await rpc('query', 'users:me');
  fs.writeFileSync(process.env.IMPSYNC2_SECOND_FIXTURE, JSON.stringify({
    workspaceId, projectId, issue: issue.id, ownerEmail: owner.email, ownerId: owner._id, schema: state.schema,
  }));
};
