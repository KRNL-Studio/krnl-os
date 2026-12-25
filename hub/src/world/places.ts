import { matchPath } from 'react-router';
import type { Place, View } from './stage';

/* Where the print sits on each kind of page. A page that needs more than its address to decide says so itself, with useScene. */

/** Under a working page: large, off to one corner and sunk until words can lie on it. It settles and then costs nothing. */
export const desk: Place = ({ left, height, hush }) => ({ x: left + 150, y: height * 0.72, zoom: 3.1, heat: 0.95, hush });

/** A phone on its side has room beside the words, as a window has, and none above them. */
const upright = ({ width, height, phone }: View) => phone && height > width;

/** As wide as the column of words on Today gets, with the space before it. */
const COLUMN = 750;

/** The start of the day: beside the words on a wide window, above them on a phone. `words` is how far down they begin, and `rows` says
    that there are things to press, up to the end of the column. It begins where they end: today-page.css draws the same lines. */
export const beside =
  (words = 0, rows = true): Place =>
  (view) => {
    const { width, height, tablet, left } = view;
    if (upright(view)) return above(width, words || height * 0.4);
    const end = Math.min(left + COLUMN, width * (!rows ? 0.52 : tablet ? 0.55 : 0.58));
    return {
      x: width * 0.775,
      y: height * 0.425,
      zoom: Math.min(width / 520, height / 300),
      reach: 0.5,
      knock: 1,
      across: [Math.max(end, width * 0.46), Math.max(width * (tablet ? 0.66 : 0.62), end + width * 0.1)],
      living: true,
    };
  };

function above(width: number, words: number) {
  return {
    x: width * 0.56,
    y: Math.max(words * 0.5, 96),
    zoom: Math.min(width / 250, Math.max(words, 210) / 230),
    reach: 0.5,
    knock: 1,
    down: [words - 78, words - 2] as const,
    living: true,
  };
}

/** The front door: signing in, first run, a new project, and pages that are not there. The drawing has the right half of a wide window,
    what the words leave of a tablet, and the top of a phone. `words` is how far down the words begin there. */
export const door =
  (words = 0): Place =>
  (view) => {
    const { width, height, tablet, left } = view;
    return upright(view)
      ? { ...above(width, words || height * 0.42), living: false }
      : {
          x: width * (tablet ? 0.87 : 0.77),
          y: height * 0.5,
          zoom: Math.min(width / 500, height / 270),
          knock: 0.97,
          across: tablet ? [left + width * 0.52, left + width * 0.66] : [width * 0.44, width * 0.62],
        };
  };

/** Behind the posters of every project: larger still, and high on the page. */
const wall: Place = ({ width, height, hush }) => ({ x: width * 0.62, y: height * 0.2, zoom: 4.4, heat: 0.9, hush });

/** How tall a project's cover is: a poster on its first page, a band above the others. */
export const coverHeight = ({ height, phone }: Pick<View, 'height' | 'phone'>, tall: boolean) =>
  tall ? (phone ? height * 0.42 + 6 : Math.min(height * 0.47, 430)) : phone ? 90 : 96;

/** The poster on a project's first page. */
export const cover: Place = (view) => {
  const { width, tablet, room = [0, 0] } = view;
  const tall = coverHeight(view, true);
  // Most names end before the drawing begins. A long one moves its edge along.
  const from = Math.max(width * 0.44, room[0] - 24);
  return upright(view)
    ? { x: width * 0.5, y: tall * 0.29, zoom: width / 270, knock: 1, down: [tall * 0.42, tall * 0.565], living: true }
    : {
        x: width * (tablet ? 0.83 : 0.77),
        y: tall * 0.52,
        zoom: Math.min(width / 640, tall / 178),
        knock: 0.92,
        across: [from, Math.max(width * 0.62, from + width * 0.12)],
        living: true,
      };
};

/** How far the drawing leans in a band, so that the ridges beside an upright stroke cross it on a slant. */
const LEAN = 0.62;

/** The band over a project's other pages: a close-up of the same drawing, leaning, between the name and the tabs. Where they stand
    close, as on a phone or beside a long name, it lies under both in tones they can be read on. At Quiet the page under the band is plain. */
export const band: Place = (view) => {
  const { width, left, phone, tablet, quiet, hush, room = [left + width * 0.2, width * 0.6] } = view;
  const foot = coverHeight(view, false);
  const under = phone || tablet || room[1] - room[0] < 320;
  const [from, to] = under ? [0, width] : room;
  const zoom = phone ? 3.4 : 4.4;
  // Leaning this way the slice begins low in the drawing and ends high, so it is taken a little above the middle to miss the foot of an L.
  const above = 6 * zoom;
  return {
    x: (from + to) / 2 - Math.sin(LEAN) * above,
    y: foot / 2 + Math.cos(LEAN) * above,
    zoom,
    turn: LEAN,
    down: [foot - 8, foot + 12],
    // Beside the band there is nothing at Quiet, nor where it would have to sink all the way.
    ...(quiet || hush === 1 ? { knock: 1 } : { hush: under ? 0 : hush }),
    ...(under ? { tones: 'under' } : { tones: 'own', across: [from, from + 100, to - 120, to], bright: true }),
  };
};

/** A project page that fills a phone, such as an open issue, has no band there. */
const inside: Place = (view) => (view.phone ? { ...desk(view), ...(view.quiet && { hush: 1 }) } : band(view));

export type Where = {
  /** The address, after /w/:workspaceId/. */
  path: string;
  place: Place;
  /** False when the page's words lie straight on the ground, with no sheet under them. */
  sheet?: boolean;
  /** The print is a part of this page, not only the ground under it, so it shows at Quiet too. */
  art?: boolean;
};

/* Every page that is not an ordinary working page. The first that matches wins. An address is looked up here before its page has
   loaded, so the print is already on its way. */
export const PLACES: Where[] = [
  { path: 'today', place: beside(), sheet: false, art: true },
  { path: 'projects', place: wall, sheet: false },
  { path: 'projects/new', place: door(), sheet: false, art: true },
  { path: 'p/:projectId', place: cover, art: true },
  { path: 'p/:projectId/apps/:pageId', place: cover, art: true },
  { path: 'apps/:pageId', place: cover, art: true },
  { path: 'p/:projectId/:section', place: band, art: true },
  { path: 'p/:projectId/chat/:channelId', place: band, art: true },
  { path: 'p/:projectId/*', place: inside, art: true },
];

/** The cover over a page. An app has a poster of its own. A project has one on its first page and a band on the others, and nothing over a
    page that fills a phone. A channel's address is its list's too, so there project-cover.css looks at what is open. */
export function coverAt(pathname: string, phone: boolean): { projectId?: string; appId?: string; tall: boolean } | null {
  const [, projectId, appId] = /^\/w\/[^/]+(?:\/p\/([^/]+))?\/apps\/([^/]+)\/?$/.exec(pathname) ?? [];
  if (appId) return { projectId, appId, tall: true };
  const at = matchPath('/w/:workspaceId/p/:projectId/*', pathname);
  const [section, page] = at?.params['*']?.split('/').filter(Boolean) ?? [];
  if (!at?.params.projectId || (phone && page && section !== 'chat')) return null;
  return { projectId: at.params.projectId, tall: !section };
}

/** Where the print stands at an address, and whether the page has a sheet. Anything not in the list is a working page. In a theme
    without art every page is on a sheet, as there is nothing on the ground to stand beside. */
export function spotOf(pathname: string, plain = false): Required<Omit<Where, 'path'>> {
  const { place = desk, sheet = true, art = false } = PLACES.find(({ path }) => matchPath(`/w/:workspaceId/${path}`, pathname)) ?? {};
  return { place, sheet: sheet || plain, art };
}
