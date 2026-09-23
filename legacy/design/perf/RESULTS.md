# Performance gate: result

**Verdict: PASS.** The web-canvas decision holds. Measured in real WebKit
(`WKWebView`, macOS 26.5, Apple Silicon), not Chrome, because both candidate shells
use the system WebKit.

Run it yourself:

```bash
cd ~/Desktop/atlas/design/perf && ./webkit-run "gate.html?n=20000&auto"
```

Interactive, drive it by hand:

```bash
cd ~/Desktop/atlas/design/perf && open -a Safari gate.html
```

## Headline numbers

Realistic board (clusters of 6 to 20 cards separated by whitespace, which is what a
research map looks like). Quality-first: no level-of-detail degradation at all.

| Cards | Pan | Zoom | Cards mounted in DOM |
|---|---|---|---|
| 5,000 | 0% dropped, 22ms worst | 0% dropped, 18ms worst | 8 |
| 20,000 | 0% dropped, 20ms worst | 0% dropped, 21ms worst | 8 |
| 50,000 | 0% dropped, 18ms worst | 0% dropped, 18ms worst | 8 |

**Board size has no measurable effect.** 50,000 cards behaves identically to 5,000,
because cost is driven by what is on screen, not by what exists.

## Reading the numbers

WebKit quantises `performance.now()` to 1ms and `requestAnimationFrame` is locked to
the display, so a frame that renders in 3ms and one that renders in 15ms both report
about 17ms. Absolute frame time is therefore meaningless here. What is measured is
whether a vsync was **missed**: at 60Hz a frame is 16.7ms, so anything over 25ms
dropped one.

`STARVED` in a report means a frame took over 400ms. That is the OS suspending
`requestAnimationFrame` because the window lost visibility, not the canvas being
slow. The harness floats the window to avoid it, but focus changes during a run can
still trigger it. Any phase flagged `STARVED` should be re-run, not believed.

## What the four techniques were worth

Each was added in response to a measured failure, not on principle.

| | Worst frame, dense 5k board |
|---|---|
| Naive: mount everything visible, full detail | **214ms** |
| \+ level of detail and budgeted mounting | 65ms |
| \+ canvas overview below 18% zoom, mount hysteresis | 63ms |
| \+ no DOM mutation while the scale is animating | 31ms |
| Realistic board, all of the above | **18ms** |

1. **One composited transform.** The camera is a single `transform` on one container.
   Cards never move during a camera change. Camera cost is constant.
2. **Spatial hash index** (1,000pt cells). Queries are O(cells in view), not O(cards).
   This is why 50,000 costs the same as 5,000.
3. **No DOM mutation while the scale is animating.** This was the single biggest win
   and the least obvious. Adding a child to a layer that is being scaled invalidates
   its cached raster, forcing WebKit to re-rasterise every frame. `cull()` itself only
   ever cost 0.1 to 0.4ms; the 69ms was the browser re-rendering. Mounting is deferred
   until the camera settles.
4. **Budgeted mounting with hysteresis.** At most 10 mounts per frame, with the
   remainder chained onto later frames. Mount inside a 900pt margin, do not unmount
   until 1,800pt, so panning along an edge does not thrash the pool.

## The one honest limitation

Scaling a layer that contains text forces WebKit to re-rasterise it. On a
**pathologically dense** board (a uniform grid, every screen packed edge to edge, over
400 cards visible at once) a manual zoom drops about 8% of frames.

Above 400 cards on one screen, a zoom gesture therefore falls back to drawing the
board as rectangles and text-bars into a single canvas, restoring live cards the
instant it settles.

This threshold is set deliberately high so the fallback is a safety valve rather than
a normal code path. A realistic board never reaches it: 8 cards were mounted in every
run above. Brainstorming, plain screen recording without Present, and Present glides
all stay full-fidelity live DOM.

An earlier tuning pass set the threshold at 60 and degraded constantly. That was
tuning against the pathological board rather than a real one, and it was wrong.

## Also proven here

`webkit-run.swift` is 80 lines and is most of what the Swift + `WKWebView` shell
option would be: a real window, a real `.app`, system WebKit, no new toolchain, and it
compiles with the `swiftc` build that already works on this machine. Worth keeping in
mind when the shell decision comes up in phase 9.
