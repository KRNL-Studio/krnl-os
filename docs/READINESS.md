# Mac readiness verification — 19 September 2026

Verified the installed `/Applications/Atlas.app`, rather than only browser
fallbacks. Home, task creation with a project and due date, project navigation,
note creation/rename/autosave/reopen, quick capture, command search, board
creation and presentation were exercised through the native app.

The native check found and fixed two editing problems: the Edit menu lacked
Select All, and its Undo/Redo commands bypassed the focused text editor.
Select All, replacement typing, Undo and Redo were then checked in a saved note.
Presentation now explicitly hides canvas controls with visibility, so controls
do not remain visible while opacity transitions are pending.

A temporary note and board were published from the app, their contents were
verified in the live Safari viewer, and both links were revoked afterward.

Automated validation passed: MCP 571 checks, runner 21 scenarios, sync 123
checks including 200 randomized schedules, and sharing API 192 checks against
the local server. The Swift release build and JavaScript syntax checks passed.
This pass did not repeat the production API mutation suite or test another
physical device.

## Mac runner

The user approved background launching for the Atlas repository. The macOS
LaunchAgent is `studio.krnl.atlas-runner`, with one concurrent run and a
60-minute timeout. `codex@macbook` works in `~/Desktop/atlas`; configuration
and the existing workspace key stay in the owner-only `~/.atlas-agent.json`.

Codex runs with `workspace-write`, shell network access disabled, no inherited
user configuration or execpolicy rules, and no additional writable roots.
Its only MCP server is Atlas, limited to cloud agent check-in, task, project,
message and run-status tools. The allowed tools have explicit unattended
approvals. Board/note filesystem tools and recursive agent summoning are not
exposed to this runner. Normal Codex temporary-directory writes remain allowed.

Stop or uninstall the runner with `app/runner/install.sh uninstall`. The
original configuration is preserved in `~/.atlas-agent.json.before-runner`.
Other devices are not enrolled by this setup.

End-to-end checks passed: an app task launched Codex to read the repository;
after configuring its MCP approvals, another run checked in, claimed the task,
posted `ATLAS_COORDINATION_OK` to the project message board, and marked the
readiness task done. The final run completed with exit code 0, and the result
and completion synced back into the installed app.

The existing local-log rewrite limitation still applies to agents that append
directly to the local log during compaction. This Mac's agent uses the cloud
backend, so that path is not enabled here.
