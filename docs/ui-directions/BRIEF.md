# KRNL OS design directions (KOB-166, phase 1)

**Decision (5 November 2026): The owner picked D · Kernel with one sidebar.** The icon strip variant stays in
`d-kernel.html` (`#rail-mission-light`) for reference only. The system work builds on D.

Three genuinely different directions, shown on the same five screens with the same data (`data.js`).
The owner picks one; only then does the system work start. Static HTML so each direction can change its
layout freely, not only its colours.

## What every direction must do

- One self-contained file, `<id>.html`, that loads `data.js`, fonts from Google Fonts, and its own
  `<style>` and `<script>`. No build step, no framework. Opens from `file://`.
- Reads `?screen=mission|issues|doc|chat|inbox` and `?theme=light|dark` (`KRNLkit.params()`), sets
  `data-theme` on `<html>`, and renders the shell plus that screen. Both themes are first-class.
- Desktop (1440 × 900): this is the desktop app window. Reserve the top-left for the macOS traffic
  lights (draw three 12 px dots) in a title bar about 38-44 px high that is also the drag region.
- Phone (390 × 844): its own layout, not a squeezed desktop. No horizontal overflow, touch targets of
  44 px, inputs at 16 px or more.
- Fill the 1440 × 900 frame: no dead right half, no page floating in a sea of beige.
- House rules: plain British English, no em dashes, no decorative shadows, no coloured left accent
  bars, no emoji in UI chrome.
- The brand: the KRNL mark is a graphite tile `#1f1f1e`, off-white ridges `#e7e7e6` and one orange
  ridge `#ea4711`. The current app's iris `#5b4bff` matches none of it. Every direction drops iris.
- Copy the data's words; don't invent features the data can't show.

## The five screens

1. **Mission control** (new): every agent and run across machines (this Mac, the ROG and build-01 over
   SSH, gpu-box offline), what each is on, live output you can watch, and start, stop and steer.
   Must show: the run that is waiting for an answer (r3) first and answerable in place; the review
   (RG-33) with Accept and Send back; four running runs with their live tail, agent, machine, issue,
   elapsed time, heartbeat and current step; Stop and Steer on each; the queue with each waiting
   reason; machines with slots used (running/limit) and status; recent runs; a New run action.
2. **Issues**: the ResumeGuru list grouped by status. Live agent work and asks visible on the row.
3. **A doc**: ResumeGuru product brief, with its table, headings, list and the agent's edit.
4. **Chat**: #general with the long message and code, the agent's result, threads and the composer.
5. **Inbox**: actionable items first (the ask, the review), with their actions inline.

## The directions

### A · Console
A dense, keyboard-first operator console: 13 px UI, 28 px rows, mono for every machine fact (ids,
hosts, times, counts, logs); panes and hairlines, never cards.
Graphite neutrals taken from the mark and one signal colour, KRNL orange, that means only "live" or
"needs you", so the screen is calm until something moves. Dark-first. Two families: Geist, Geist Mono.

### B · Paper
Calm and literate, like a shared notebook: 15 px text on warm paper, Source Serif 4 titles over a quiet
Geist UI, a 680 px reading measure, statuses as words, generous rows.
Almost no colour: ink for actions, one vermilion dot for anything that needs you. Agents read as
colleagues writing alongside you; their output is a readable transcript first, a terminal second.

### C · Signal
Bold and spatial: graphite chrome straight from the mark (the sidebar is graphite in both themes),
bright work surfaces, Bricolage Grotesque for titles and big numbers, mid density.
Colour means who: every agent and person keeps one identity colour (from `hue`) across tiles,
avatars, chat and issues; state is shape, not colour. KRNL orange for primary actions only.

### D · Kernel (round 3, after the owner's review)
The owner ruled out B and asked for a mix of A and C: professional, clean and modern like the best work
tools, bold but light and fast, and right on every screen. D keeps A's structure (hairlines, mono for
machine facts, a real terminal, quiet until something moves) and takes C's pulse (orange main buttons,
one muted colour per agent, big numbers, a live work pill on issue rows). One sidebar and one inset
work panel; Geist and Geist Mono only; six sizes (11, 12, 13, 15, 20, 28); no shadows. Orange means it
is your move: the main button, and anything waiting for you.
The system in the app (KOB-166, `hub/src/index.css`) ships seven sizes: 17 was added for doc prose
(11, 12, 13, 15, 17, 20, 28).

## Round 2: desktop, offline, encryption and the daemon

KRNL OS's core is being rebuilt in Rust; this React UI becomes the UI of a Tauri 2 app (Mac,
Windows, Linux) and stays the web app. Every direction adds these screens, on the new data in
`data.js` (`processes`, `terminal`, `sync`, `security`; see `DATA-SHAPES.md`):

6. **terminal**: one run opened full size from mission control. Left: the machine list (this Mac,
   the ROG and build-01 over SSH, gpu-box offline) with each machine's agent processes from
   `processes` (agent, CLI, pid, CPU, memory, state). Main: `terminal.scrollback` in full, with the
   diff lines and the owner's own steer shown in the stream, and an input line where he is typing
   (`terminal.typing`), saying who is steering and who is watching. Stop, Interrupt and Detach.
   Run details: issue, branch, files changed.
7. **offline**: #general while this Mac has been offline 14 minutes (`sync`). A calm but clear
   connection status in the window chrome, when it last synced, the three changes waiting to sync
   (a panel or popover, open), the unsent message at the end of the feed marked as waiting to send,
   teammates' presence unknown, remote machines unreachable while agents on this Mac keep going.
8. **lock**: the window locked. Workspace, Unlock with Touch ID, or a passphrase, "Encrypted on
   this device", locked after 15 minutes idle. Phone: Face ID.
9. **recovery**: first run, step 2 of 3: save your recovery key (`security.recoveryKey`), what it is
   for (the only way back in if every device is lost; KRNL cannot recover it), copy and save, and a
   check that it is stored before Continue.
10. **pair**: adding a device by matching a code (`security.pairing`). Desktop: this Mac approves
    ROG workstation once the codes match, with "They don't match". Phone: the phone is the new
    device, showing the same code and waiting for approval.

Desktop window (1440 only, two extra shots):
- **web** (`?screen=web`, which `KRNLkit.params()` turns into issues with `frame: 'web'`): Issues as
  it looks in a browser tab. Draw a plain browser bar on top (one tab, address
  `os.krnl.studio/w/krnl/p/rg/issues`), no traffic lights, no drag region; show how the title bar
  row and the sidebar adapt.
- **regions** (`?screen=regions`, mission control with `regions: true`): mark the title bar's empty
  space with `data-drag` (Tauri's `data-tauri-drag-region`) and the traffic-light reservation with
  `data-lights`; `data.js` draws them. Buttons, search and tabs inside the bar are not drag regions.
