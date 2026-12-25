# The world: ground, print and sheet

Every page of the app stands in the same room. Read this before you build a page in it.

```
ground   the window. The theme's own colour at home, the project's colour inside a project.
print    one living drawing on the ground, under everything. It is the same canvas on every page.
rail     the sidebar, straight on the ground. A phone has a bar at the bottom instead.
cover    a project's name and tabs, on the ground above the sheet.
index    a page's own list, straight on the ground, beside the sheet.
sheet    the paper the page is on.
```

## Give your page a place

`PLACES` in [`places.ts`](places.ts) is the one list of where the print stands on each address. An address that is not in it
is an ordinary working page: a sheet, with the print sunk under the index. Most pages need no entry.

```ts
export const PLACES: Where[] = [
  { path: 'today', place: beside(), sheet: false },      // the words lie on the ground
  { path: 'p/:projectId', place: cover, art: true },       // the poster on a project's first page
  { path: 'p/:projectId/:section', place: band, art: true },
];
```

- `path` is the address after `/w/:workspaceId/`. The first match wins.
- `place` is a function from the window to a spot: `x`, `y` and `zoom` of the drawing, how far it sinks (`hush`, 0 to 1), where
  it is whole (`across`, `down`), how much is held back outside that (`knock`), and whether it moves by itself (`living`). `tones: 'own'`
  takes every tone from the project's colour, and `tones: 'under'` the ones that words can lie on. Keep it pure and quick.
  It is asked again when the window or the colours change.
- `sheet: false` lays the page's words straight on the ground.

The table is read before the page has loaded, so the print is already on its way when the page arrives.

A page that knows more than its address says so with `useScene`, and only about what it changes:

```tsx
useScene({ place: useMemo(() => beside(wordsBeginAt), [wordsBeginAt]) });
useScene({ shape: 'heart' });   // a drawing we have, or any one character: 'A', '7', 'ह'
useScene({ lamps });            // one light for each AI that is really running
```

The newest wish wins, field by field, and goes when the page closes. The shell's own wish lies under all of them. Keep the values stable (`useMemo`, or a constant outside the
component): a new object is a new wish. `gather()` in [`stage.ts`](stage.ts) scatters the print and lets it come together again.
Use it for a moment worth marking, not for a button.

`useScene({ soon })` names projects someone may open next. Their drawings are made while nothing moves. It adds to what the rest of the
page asked for: the shell names the first few projects, and Today those of its day.

Never draw your own canvas for decoration, and never wait for the print. The page must be right without it.

## Inside a project

The shell draws the cover over every page of a project: a poster on its first page, a band of 96 px on the others. The project's
name, its tabs, More and Share are there, so a page inside a project has no project name, no page switcher and no tabs of its own.
Its header has only its own title and tools.

An app has a cover too, in a project or out of one: its own colour and drawing, its headline and its tabs
([`AppCover.tsx`](../appPages/AppCover.tsx)). `coverAt()` knows its address, so the project's cover makes way for it.

- The tabs come from `projectPages()` in [`projectPages.ts`](../shell/projectPages.ts). Add, remove or reorder a page there and the
  row, the More menu, the number keys and Command K follow.
- On a phone, a page inside a section (`/issues/:id`, `/docs/:id`) fills the screen and has no band. `coverAt()` decides from the
  address. A channel shares its address with its list, so [`project-cover.css`](../shell/project-cover.css) hides the band when the page has an
  `.index-back` button.
- The band's height is taken off `--shell-h` for you.
- The first page's sheet rises over the poster as the panel scrolls, until a band is left, however short the page is. The browser's own
  scrolling moves it: the panel begins where a band would end, and the poster shows through the first part of it (`UnderPoster` in
  [`Cover.tsx`](../shell/Cover.tsx)). All the app does is fold the poster's words to the band once, and open them once at the top
  ([`useRise.ts`](../shell/useRise.ts)).

The words the drawing sets at 15 px and up use a line height of 1.45, not our usual 1.5. Set it on your page's root, or your lines
sit a pixel or two high beside the drawing.

## Colours

Never read a project's colour yourself. `data-surface` picks the right values for the same names:

| You want | On the ground (`data-surface="frame"`) | On the sheet (`data-surface="page"`) |
|---|---|---|
| behind the words | `--background` | `--background` |
| words | `--foreground`, `--muted-foreground` | the same |
| focus, the lit full stop | `--ring` | `--ring` |
| the main button | `--primary-fill`, `--primary-foreground` | the same |
| hover, chosen, pressed | `--fill-hover`, `--fill-selected`, `--fill-pressed` | the same |

From the sheet, the ground is `--sidebar`. [`world.ts`](../theme/world.ts) works these out from the project's colour and the
theme, and forces the contrast: 4.5:1 for words, 3:1 for controls and focus, whatever colour comes in. Words may lie on a sunk
print. They may not lie on a lit one, so on a lit print keep to the side it is knocked out of.

`<ProjectPrint name color />` is a project's small print, for a row or a tile. It is drawn once, when the machine is idle, and
kept. Until then it is the letter on its ground.

## Size

The frame says its sizes on the way down. Use them instead of the window's height.

| Name | What it is |
|---|---|
| `--shell-h` | the height of the sheet. A page that fills it uses this, never `100vh` |
| `--rail` | the width of the sidebar, 0 on a phone |
| `--cover` | the height of a project's cover, 0 without one |
| `--bar` | the height of the line across the top in the Path layout, 0 in the others |
| `--phone-bar` | the height of a phone's bar, 0 when it is away |

A list beside a page is `ShellView` in [`Regions.tsx`](../shell/Regions.tsx). It puts the list on the ground on a wide window and
in the page's place on a phone. Add its title to `listAt()` in [`pageLists.ts`](../shell/pageLists.ts) too: the same column then stands
there while the page's code loads, and nothing moves when it arrives.

A person can pick a sidebar of icons, the same with words, a tree of the open project, or a path in one line across the top. The
frame draws all four and says its sizes, so a page needs nothing for them. On a reload the sidebar stands from the first frame, as a
copy of how it last stood ([`firstFrame.ts`](../shell/firstFrame.ts)), until the app draws the real one in the same place.

## Speed

- While something moves or is dragged, change only `transform` and `opacity`, through a ref. No React state per frame, no layout.
- Nothing is built for the first time during a move. Load it when the machine is idle, before it is needed.
- A page's own sizes are set on the page, not on `:root`. Its style sheet arrives while another page is open, and a new value on the
  root styles every element of that page again. Work its type out from `--text-root`: `--text-base` is larger inside the shell on a phone.
- The code of the places in the sidebar loads by itself, one at a time, once the first page has settled (`warmPlaces` in
  [`prefetch.ts`](../lib/prefetch.ts)). A new place in the sidebar goes in that list. Export its page from `lazyPages.ts`.
  What they open with is asked for first, in one request. Today's answers cost the core the most, so they wait until a pointer or the
  keyboard comes near the sidebar. On a slow line, or with data saver on, nothing is loaded ahead.
- The print stops drawing when it has settled, when the window is hidden or somebody has left it for another, and for reduced motion.
  One that drifts goes on for ten seconds after somebody has come to it or pointed at it, and then settles. A page at rest costs
  nothing: keep it so.
- A print at rest is a plain picture of only the part with ink on it, painted together with the page
  ([`rest.ts`](../print/app/rest.ts)). The canvas that draws is one pixel large until the next frame, and that frame is drawn at once.
  So keep what lies over the print out of layers of its own: no `will-change` on something that stands still.
- Nothing is drawn while a panel scrolls. The graphics card is the panel's own then.
- A picture of a print at rest is drawn from one number, the time. Make no objects for it: what is thrown away thirty times a second
  has the browser tidy up all of the app's memory again and again.
- A device that cannot keep up gets fewer pixels, then a print that holds still. One without a graphics card gets a picture and no
  canvas at all. [`device.ts`](device.ts) remembers which. Browsers on our test machines have no graphics card, so they show the
  picture. To see the moving print there, set `atlas.print.device` to `{"chosen":"moving"}` in local storage.

## How loud it is

Every theme says how much art it has, in its `art` part (see [the theme README](../theme/README.md)). A person can turn it up or down
on any theme, and their choice wins. Three levels:

- **Full**: the print is under every page and drifts by itself while somebody looks at it.
- **Quiet**, which everyone starts on: the print shows only where it is a part of the page, and moves only when someone does
  something. Every other page is plain ground and paper. The engine is not
  loaded until the page has its own words and the machine is idle.
- **Off**, as in Plain: no print, no canvas and no engine at all. A project is its letter on its colour.

Say that the print is a part of your page with `art: true`, in `PLACES`, or in `useScene` for an empty page:

```tsx
useScene({ art: nothingHere });
```

A person can put their own drawing, a letter or a picture in place of the mark, in a theme they make. It shows wherever the mark does
at home. A project keeps its own print. A picture hangs in [`backdrop.ts`](backdrop.ts): faint enough for words anywhere, and whole only
where `across` and `down` keep the words away. So a page that gives the right place needs nothing more for it.

No page may need the print for its layout, its headline or its meaning. Where you draw data as dots, draw a plain form too:

```tsx
const plain = usePrintLevel() === 'off';   // from '@/theme/useLook'
return plain ? <StatusIcon status={status} /> : <Dots status={status} />;
```

To offer the three levels, give `ART` from [`ArtPicture.tsx`](ArtPicture.tsx) to a `SegmentedControl` with `className="pictures"`. It draws
each one as the app in small, in the colours on show, and needs no workspace. `<ArtPicture level />` is one picture alone.

In CSS the level is `:root[data-art='full' | 'quiet' | 'off']`. Look at your page at Quiet first, as most people will only ever see
that. Then Plain light and dark, where it has to look finished. Then Full.

## What an AI is called

An AI on a device signs its work `claude-code@rog`. Nobody should have to read that. Draw every AI's name, and every line the core
wrote with names in it, through `aiName()` in `src/lib/aiName.ts`: "Claude Code". Where one tool can run on two devices, as in Your
AIs or an assignee menu, use `aiNameOn()`: "Claude Code on rog". Send the core the name it knows, never the drawn one.
