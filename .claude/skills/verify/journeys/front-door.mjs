import assert from 'node:assert/strict';
import { mcpClient } from './mcp-client.mjs';

/* A new person's first minutes, by keyboard. Three questions: what to call them, what they are working on, and which
   AIs to bring. The tab closes in the middle and comes back to the same question. An AI then signs in for real, and
   its row says "Here" by itself; the one that did not still says "Connect". Today offers three things. Telling the
   AIs about yourself goes from the list once it is saved, asking the AI to plan the project copies the words, and one
   hidden by hand stays away after a reload. A second project opens as soon as it is made, both are on the Projects
   page, and an address that is not there says so with a way back.

   Run it with: node .claude/skills/verify/atlas-verify.mjs run .claude/skills/verify/journeys/front-door.mjs
   (and --phone). */

export default async ({ page: owner, url, state, person }) => {
  const phone = owner.viewportSize().width < 768;
  const run = Date.now().toString(36).replace(/[^a-z]/g, '');
  const them = await person(`maya${run}`.slice(0, 20));
  const { page, rpc, shot } = them;
  const asked = (question) => page.getByRole('heading', { level: 1, name: question }).waitFor();
  const answer = async (question, words) => {
    await asked(question);
    await page.waitForFunction((name) => document.activeElement?.labels?.[0]?.textContent === name, question);
    await page.keyboard.press('ControlOrMeta+a');
    await page.keyboard.type(words);
    await page.keyboard.press('Enter');
  };
  const large = () => page.locator('.front-big').evaluate((field) => Number.parseFloat(getComputedStyle(field).fontSize));

  /* ---- three questions */
  await page.goto(url('/signin'));
  await asked('What should we call you?');
  assert.equal(await page.getByRole('radio', { name: 'Quiet' }).isChecked(), true);
  await shot('first-name');
  await answer('What should we call you?', 'Maya');
  await asked('What are you working on?');
  await page.goto(url('/signin'));
  await answer('What are you working on?', 'Harbour');
  await asked('Bring your AIs.');
  await page.goto(url('/signin'));
  await asked('Bring your AIs.');
  const [{ _id: workspaceId }, ...others] = await rpc('query', 'workspaces:mine', {});
  assert.deepEqual(others, [], 'coming back made a second workspace');
  const { projects } = await rpc('query', 'workspaces:get', { workspaceId });
  assert.deepEqual(projects.map(({ project }) => project.name), ['Harbour']);

  /* ---- an AI signs in, and only its row says so */
  const row = (name) => page.locator('.front-ais > li').filter({ hasText: name });
  await row('Claude Code').getByRole('button').first().click();
  await page.getByText('Waiting for Claude Code to say hello').waitFor();
  assert.equal(await page.getByText('Here', { exact: true }).count(), 0, 'an AI is here before it signed in');
  await shot('first-ais');
  await mcpClient({ url, rpc, state: { ids: { workspaceId } } }, 'Claude Code');
  await row('Claude Code').getByText('Here', { exact: true }).waitFor();
  await row('Codex').getByText('Connect', { exact: true }).waitFor();
  await shot('first-ai-here');
  await page.getByRole('button', { name: 'Open KRNL OS' }).press('Enter');

  /* ---- the first day */
  await page.waitForURL(url(`/w/${workspaceId}/today`));
  const steps = page.getByRole('list', { name: 'To start with' });
  const step = (title) => steps.getByRole('listitem').filter({ hasText: title });
  await step('Tell your AIs about you').waitFor();
  assert.equal(await step('Bring your AIs').count(), 0, 'an AI is here, and Today still asks for one');
  await shot('first-day');
  await step('Tell your AIs about you').getByText('Write it').click();
  await page.waitForURL(url(`/w/${workspaceId}/about`));
  // A phone waits for a tap before it opens its keyboard.
  await page.getByLabel('A new line').click();
  for (const line of ['I run a small harbour', 'I like short answers']) {
    await page.keyboard.type(line);
    await page.keyboard.press('Enter');
  }
  await page.getByLabel('Line 2', { exact: true }).waitFor();
  await shot('first-about');
  await page.goBack();
  await step('Tell your AIs about you').waitFor({ state: 'detached' });
  const { lines } = await rpc('query', 'aboutMe:get', {});
  assert.deepEqual(lines.map(({ text }) => text), ['I run a small harbour', 'I like short answers']);
  await step('Ask Claude Code to plan Harbour').getByRole('button', { name: 'Ask' }).click();
  await step('Ask Claude Code to plan Harbour').getByText('Plan my project "Harbour" in KRNL OS.').waitFor();
  await step('Bring in what you have').getByRole('button', { name: 'Hide' }).click();
  await step('Bring in what you have').waitFor({ state: 'detached' });
  await page.reload();
  await step('Ask Claude Code to plan Harbour').waitFor();
  assert.equal(await step('Bring in what you have').count(), 0, 'a hidden step came back');
  await rpc('mutation', 'issues:create', { projectId: projects[0].project._id, title: 'Survey the quay' });
  await steps.waitFor({ state: 'detached' });

  /* ---- a second project, and all of them */
  await page.goto(url(`/w/${workspaceId}/projects`));
  const poster = (name) => page.getByRole('main').getByRole('link', { name: new RegExp(`^${name}`) });
  await poster('Harbour').waitFor();
  await page.getByRole('main').getByRole('link', { name: 'New project' }).or(page.getByRole('main').getByRole('button', { name: 'New project' })).first().click();
  await asked('New project');
  await page.waitForFunction(() => document.activeElement?.id === 'project-name');
  assert.ok((await large()) >= (phone ? 48 : 90), 'the answer is not large');
  await page.keyboard.type('Lantern');
  await shot('project-new');
  await page.keyboard.press('Enter');
  await page.waitForURL(new RegExp(`/w/${workspaceId}/p/[^/]+$`));
  await page.getByRole('banner').getByRole('heading', { level: 1, name: 'Lantern' }).waitFor();
  await shot('project-empty');
  await page.goto(url(`/w/${workspaceId}/projects`));
  await poster('Lantern').waitFor();
  await shot('projects');

  /* ---- nowhere */
  await page.goto(url(`/w/${workspaceId}/nowhere`));
  await page.getByText('This page does not exist').waitFor();
  await page.getByRole('link', { name: 'Go to Today' }).or(page.getByRole('button', { name: 'Go to Today' })).click();
  await page.waitForURL(url(`/w/${workspaceId}/today`));
  await page.goto(url(`/w/${state.ids.workspaceId}/today`));
  await page.getByRole('heading', { level: 1 }).waitFor();
  assert.equal(await page.getByText('Verify', { exact: true }).count(), 0, 'a workspace they are not in told them its name');
  await shot('lost');
};
