# Reporting a security problem

If you find a way to reach something in KRNL OS you should not, or a secret that is not kept safe,
email **team@krnl.studio** with "Security" in the subject. Please don't open a public issue for it.

Say what you found, where, and the steps that show it. A link, request or screenshot helps. Test only
with your own accounts and workspaces, and don't read, change or delete anyone else's data to show a
problem.

## What happens next

1. We reply to say we have your report, and tell you who is looking at it.
2. We check it and tell you what we found: whether we can reproduce it, and how serious it is.
3. If it is a real problem, we fix it and tell you when the fix is live.
4. If you would like credit, we name you when we write about the fix.

## What counts

- os.krnl.studio, its `/api` and its remote MCP server at `/api/mcp`;
- the agent kit (the runner, the MCP server and the history importer under `hub/public/agent`);
- changes.krnl.studio (what changed?).

Denial of service, spam, social engineering and problems in other companies' services are out of scope.
