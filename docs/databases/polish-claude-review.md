# Claude's review of round-01 (priority order)

These come first, ahead of small fixes. The aim is to look calm like Notion or Linear: the data is the hero, and the controls stay quiet until wanted.

1. **The toolbar is far too busy** (every view, both sizes; on phone it takes about half the first screen before any data). Today it shows `+ View`, `View actions`, search, `View options`, `Watch responses`, `Properties`, `New`, `▶ ▾`, `Forms`, `Import CSV`, `Export CSV`, `Export JSON`, the "Include related databases" checkbox, and per-view selects (Swimlanes, Cover/Card size, Date property/Month, timeline Zoom/Start/End/Show properties).
   - Target, in one row: view tabs (`+` as the last tab), then on the right: Filter, Sort, a search icon that expands, `⋯`, and `New` with a `▾` for templates.
   - `⋯` holds: view settings (layout, group, swimlanes, cover, card size, date property, zoom), Properties, Forms, Watch responses, Import (CSV, Google Sheets), Export (CSV and JSON; "Include related databases" lives inside the export dialog), Duplicate/Rename/Delete view (today's "View actions").
   - Keep calendar Previous/Today/Next and the month label, and timeline Today and arrows, as a slim navigation row.
   - On phone: tabs scroll sideways; one row of icons; no wrapping.
   - The tiny "Shared" label before the tabs reads as noise. Show personal views with a small icon on their tab instead.
2. **Dark mode select/status tags are unreadable:** dark blue on dark ("New") and dark green ("Won") on the board, list and calendar. Use tag colour tokens with a light and a dark pair (Notion-style muted backgrounds, light text in dark mode). Check every option colour in both themes.
3. **The row page and peek look like a form:** every property is a lavender boxed input with a pencil.
   - Show plain values in a two-column property list. Hover gives a subtle background; click edits in place; empty shows a muted "Empty".
   - Give the page a big title (like a doc title) above the properties, not just the tiny header text.
   - Select and multi-select render as tags on one line, not tall boxes.
   - Group the system fields (Created, Edited, ID) at the bottom, or behind "Show more".
   - Use the app's date format ("9 Oct 2026, 03:03"), not "10/9/2026, 3:03:07 AM". Apply the same to the Date column ("2 Oct → 9 Oct", or with the year when it isn't the current year), not ISO.
4. **Table row clutter:** `⋯ ↗` (and `✎ ▶`) show on every row, and a `+` sits in every relation cell. Show them only on hover or focus (and for the selected row on touch). Numbers: the formula "Forecast" shows `15000` next to a currency Amount; format formula output by its type or the number format. The footer "sum: 68,50,000" lacks the currency format of its column.
5. **List view on phone:** names truncate to "Aara…" while tags wrap into tall boxes and amounts clip. On narrow screens put the title on its own line with properties below it, or drop to title plus one property. Also drop the stray `▾`/`⋯` columns on phone.
6. **Board:** the "Empty 0" column should read "No Status" (use the property name), hide when empty by default (with a setting to show it), and sit last.
7. **Gallery:** with "Automatic" cover and no image or page content, the cards show a big blank grey block. Hide the cover area when there's nothing to show.
8. **Calendar on phone:** only Mon–Thu are visible and the rest is cut off. Use a scrollable week or an agenda list on phone.
9. **Timeline:** "Previous year / Next year" with Zoom "day" is odd. Use arrows that move by the visible range, and move the zoom, dates and properties controls into `⋯` view settings.
10. **Doc embeds:** each linked view repeats its search and view-option buttons. Embeds should show the title and view tabs, with controls only on hover or focus.
11. **Public form:** looks good. Use the Atlas accent for Submit (it's a different blue) and keep the small "ATLAS" mark.
12. The tour reports the 422 from the deliberate invalid form submission as a console error. Allow-list that one expected error in the tour, not globally.
