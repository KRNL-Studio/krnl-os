# About me and Decisions

What a person's AIs read before they start. About me is one page of short lines about the person, and Decisions is a dated list
of what was settled and why (`hub/src/memory/`).

## Sub-features

- `about-lines` every line is a field. Enter saves it and goes to the next, Escape puts it back, an emptied one goes with an Undo.
  What is typed is kept in the tab until the core has it, with "Not saved" and "Try again" under the line.
- `about-fading` a line nobody has checked for two months starts to lose ink, and is palest at nine. Its age is said in words too,
  and "Still true" makes it new. Themes without art turn the line grey instead. It never goes under 4.5:1.
- `about-readers` the sentence under the title always says who can read the page now, and what AIs may do. It opens on a switch
  for each workspace, "Write", "Ask first" or "Only read", and the words an AI is told.
- `about-asks` what an AI wants to write while it has to ask, with "Approve" and "No".
- `about-history` "What changed" lists every change, with Undo, and clears for good after a question.
- `about-others` teammates who share theirs with this workspace, each a page that is only read.
- `decided` the decisions of a project, or of the whole workspace. "Change" writes the new one, and the old one stays, struck
  through, with a link to what replaced it. "⋯" opens its page, corrects the words, lets it stand again, or archives it.

## How to get to it (user POV)

- Docs in the sidebar: the cards "About me" and "Decisions" come first. A project's Docs has its own Decisions card.
- Command K, "About me" or "Decisions". New, then "Decision", in any library.
- `/w/<ws>/about`, `/w/<ws>/about/<member>`, `/w/<ws>/decided`, `/w/<ws>/p/<project>/decided`.

## Driving it with atlas-verify

- **Journey.** `run journeys/memory.mjs` (and with `--phone`). A connected AI writes a line, changes the one under the caret, asks
  first and reads the brief. The network goes and comes back. A second person sees the page only while it is shared. A decision is
  written, changed and opened. It leaves both pages as it found them.

## Traps

- About me belongs to the person, not the workspace, so it outlives a run. A journey takes away the lines it wrote.
- A line's id changes with its words. Read `aboutMe:get` for the id before an AI's `about_me_write`.
- "Try again" is also in the shell's own notice while the network is away. Look for it inside the list "About me".
- A line on screen is a `textbox` named "Line 1", not text. `getByText` does not find it.
