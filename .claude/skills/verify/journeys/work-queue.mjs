import fs from "node:fs";
export default async ({ page, url, state, settle, shot, rpc }) => {
  const workspaceId = state.ids.workspaceId;
  const projectId = state.ids.projectId;
  const device = await rpc("mutation", "keys:create", {
    workspaceId,
    label: "Synthetic queue device",
  });
  const widthKey = page.viewportSize().width;
  const agent = `queue-proof-${widthKey}@test`;
  const issue = await rpc("mutation", "issues:create", {
    projectId,
    title: `Queue checklist ${widthKey}`,
  });
  const call = async (action, args = {}) => {
    const res = await fetch(url("/api/agent"), {
      method: "POST",
      headers: {
        authorization: `Bearer ${device.key}`,
        "content-type": "application/json",
      },
      body: JSON.stringify({ agent, action, args }),
    });
    const body = await res.json();
    if (!res.ok || body.error)
      throw new Error(body.error?.message ?? `Agent HTTP ${res.status}`);
    return body.result;
  };
  await call("checkin");
  const members = await rpc("query", "members:list", { workspaceId });
  const agentId = members.find((m) => m.member.name === agent).member._id;
  const follow = await rpc("mutation", "issues:create", {
    projectId,
    title: "Integrate reviewed checklist",
  });
  await page.goto(url(state.routes.issues));
  await settle();
  // The system Select: open it, then pick the option by its label.
  const choose = async (name, option) => {
    await page.getByRole("combobox", { name, exact: true }).click();
    await page.getByRole("option", { name: option, exact: true }).click();
  };
  // A queue nobody has used yet is one switch in Display. Once it is used, a wide window has it beside List and Board.
  const beside = page.getByRole("radio", { name: "Work queue", exact: true });
  if (await beside.isVisible()) await beside.click();
  else {
    if (widthKey < 768) await page.getByRole("button", { name: /^Filter/ }).click();
    await page.getByRole("button", { name: "Display", exact: true }).click();
    await page.getByRole("switch", { name: "Work queue" }).click();
    await page.keyboard.press("Escape");
  }
  await page
    .getByRole("heading", { name: "Work queue", exact: true })
    .waitFor();
  await choose("Queue issue", `${issue.key}: Queue checklist ${widthKey}`);
  await choose("Queue worker", agent);
  await page.getByRole("button", { name: "Add to queue", exact: true }).click();
  const first = page.getByRole("region", {
    name: `${issue.key}: Queue checklist ${widthKey}`,
    exact: true,
  });
  await first.waitFor();
  await choose("Queue issue", `${follow.key}: Integrate reviewed checklist`);
  await page
    .getByRole("checkbox", {
      name: `${issue.key}: Queue checklist ${widthKey}`,
      exact: true,
    })
    .check();
  await page.getByRole("button", { name: "Add to queue", exact: true }).click();
  const second = page.getByRole("region", {
    name: `${follow.key}: Integrate reviewed checklist`,
    exact: true,
  });
  await second.getByText("Blocked", { exact: true }).waitFor();
  await first.scrollIntoViewIfNeeded();
  await shot("queue-dependent-blocked");
  await call("issue_update", { id: issue.id, claim: true });
  const before = await call("work_queue", { project: projectId });
  const revision = before.rows.find((r) => r.issue._id === issue.id).issue
    .workQueue.revision;
  await call("work_result", {
    id: issue.id,
    revision,
    summary:
      "Implemented checklist. Synthetic API, race and review checks passed. Human review remains required.",
    pull_request: "https://github.com/example/queue-proof/pull/17",
    evidence_url: "https://example.com/queue-proof/17",
  });
  // Realtime is deliberately off in the isolated instance, so reload to read saved state.
  await page.reload();
  await settle();
  await first.getByText("Needs review", { exact: true }).waitFor();
  await first.scrollIntoViewIfNeeded();
  await shot("queue-human-review");
  await first
    .getByRole("textbox", { name: `Review note ${issue.key}` })
    .fill(
      "Independently inspected synthetic PR and evidence. Ready for the dependent job.",
    );
  await first
    .getByRole("button", { name: "Accept result", exact: true })
    .click();
  await first.getByText("Accepted", { exact: true }).waitFor();
  const persisted = await rpc("query", "workQueue:list", { projectId });
  const savedFirst = persisted.rows.find((r) => r.issue._id === issue.id);
  const savedSecond = persisted.rows.find((r) => r.issue._id === follow.id);
  if (
    savedFirst.issue.workQueue.state !== "accepted" ||
    savedFirst.issue.status !== "done" ||
    savedSecond.blocked
  )
    throw new Error("Review did not persist or unlock dependency");
  await page.reload();
  await settle();
  await first.getByText("Accepted", { exact: true }).waitFor();
  await second.getByText("Ready", { exact: true }).waitFor();
  await first.scrollIntoViewIfNeeded();
  const width = await page.evaluate(() => ({
    viewport: innerWidth,
    page: document.documentElement.scrollWidth,
  }));
  if (width.page > width.viewport)
    throw new Error(`Horizontal overflow: ${JSON.stringify(width)}`);
  await shot("queue-accepted-persisted");
  // Safe synthetic readback only. Do not persist the temporary device key.
  fs.writeFileSync(
    `${state.evidence}/readback-${width.viewport}.json`,
    JSON.stringify(
      { projectId, first: savedFirst, second: savedSecond, viewport: width },
      null,
      2,
    ),
  );
};
