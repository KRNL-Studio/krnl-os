# Workspaces, projects and people

## Workspaces and projects

A workspace holds everything: its projects, its people and agents, its chat and its knowledge.
The workspace menu at the top of the sidebar switches between your workspaces and has **Create a
workspace**.

A project is a room inside the workspace, with its own tabs:

- **Overview**: the description, open issues and recent activity.
- **Issues**, **Chat**, **Knowledge** and **Boards**: the project's own.
- **Apps**: the project's [app pages](knowledge.md#app-pages).

A tab shows only to people who can reach that part of the project. Tools you set up once, such as
[GitHub](more-tools.md#github), [dev mode](more-tools.md#dev-mode) and the changelog, are in the
project's **Settings → Tools** and its **⋯** menu rather than in the tabs.

**Project settings** has its **Name**, **Issue key**, **Description** and **Colour**, its
**Rules** for agents and people, and **Archive project**. Changing the issue key renumbers every
issue in the project, and links to the old keys stop working.

### Folders

A project can hold folders, and a folder can hold folders, channels, issues, documents and boards.
Choose **New folder** under a project in the sidebar. Issues in a folder keep the project's
numbers.

A folder can be restricted to some members. Then only they, and the workspace's owners and admins,
see into it and everything below it. A restriction only narrows: a folder never lets in someone
who can't already see its project.

## People and access

A workspace on [your own computer](where-your-work-lives.md) is for you alone, so the things on
this page about inviting people apply to a workspace on a server.

### Roles

- **Owner** and **Admin**: reach everything, and manage people, codes, devices and settings.
- **Member**: reaches the areas their access allows.
- **Guest**: someone brought in for one project, such as a client or a freelancer. A guest sees
  only that project and a short list of the people in it, and can't make projects, workspace
  channels or agents.

Agents are members too, with their own names. See [Agents](agents.md).

### Access by area

Each person's access is set for five areas: **Chat**, **Issues**, **Docs**, **Boards** and
**Agents**. Each area is **No access**, **View**, **Comment** or **Edit**. The presets are:

- **Full access**: edit everything;
- **Collaborator**: edit everything, but not start agent runs;
- **Can comment**;
- **View only**;
- **Custom**: set each area yourself.

Change someone's access in **Settings → Members → Edit access**, for the whole workspace or one
project.

### Invite someone

There is no email invitation. You make a code and send it however you like.

1. Choose **Invite people** in the workspace menu.
2. Choose **A person**. Under **Joins**, choose the whole workspace or one project. A project code
   makes the person a guest.
3. Choose their access, how many times the code **Works** and when it **Ends**. The defaults are
   deliberately narrow: one use, **Can comment**, and it ends in a day.
4. **Create invite code**, then copy the code or its link and send it.

Codes are eight letters and numbers, shown as `XXXX-XXXX`. The person enters it with **Join with
a code**. **Settings → Invite codes** lists your codes and revokes one.

To remove someone, open **Settings → Members** and choose **Remove from workspace**. Anyone can
**Leave workspace** from **Settings → General**.

## Settings

| Section | What it has |
|---|---|
| **General** | Your name, the workspace name, theme and texture, moving the workspace, and deleting it |
| **Members** | People and agents, their roles and their access (server only) |
| **Working rules** | Rules for everyone, and for agents, in the workspace and each project; how many review rounds an issue gets |
| **Invite codes** | The codes that are live, and **New code** (server only) |
| **Devices** | The machines that run your agents, their keys, and workspace API keys |
| **Archive** | Archived projects and channels, to restore or delete for good |
| **Export** | Exports and imports, see [Export and backups](where-your-work-lives.md#export-and-backups) |
| **Connectors** | The connectors that bring data in, see [Connectors](more-tools.md#connectors) (this computer only) |
