import type { SVGProps } from 'react';

/* The app's own icons for its places. One pen: a 24 px box, a 1.75 px round line and no fill. */

type Glyph = (props: SVGProps<SVGSVGElement>) => React.ReactElement;

const glyph =
  (d: string, more?: React.ReactElement): Glyph =>
  (props) => (
    <svg viewBox="0 0 24 24" width={24} height={24} fill="none" stroke="currentColor" strokeWidth={1.75} strokeLinecap="round" strokeLinejoin="round" aria-hidden {...props}>
      {more}
      <path d={d} />
    </svg>
  );

export const TodayGlyph = glyph(
  'M12 2.5v2.6M12 18.9v2.6M2.5 12h2.6M18.9 12h2.6M5.3 5.3l1.8 1.8M16.9 16.9l1.8 1.8M18.7 5.3l-1.8 1.8M7.1 16.9l-1.8 1.8',
  <circle cx={12} cy={12} r={4.2} />,
);
export const InboxGlyph = glyph(
  'M3.5 13.5 6 5.6A1.6 1.6 0 0 1 7.5 4.5h9A1.6 1.6 0 0 1 18 5.6l2.5 7.9v4.4a1.6 1.6 0 0 1-1.6 1.6H5.1a1.6 1.6 0 0 1-1.6-1.6ZM3.5 13.5H8l1.5 2.6h5l1.5-2.6h4.5',
);
export const IssuesGlyph = glyph('m8.6 12.2 2.3 2.3 4.6-4.8', <circle cx={12} cy={12} r={8.2} />);
export const DocsGlyph = glyph('M6 3.5h8.2L18.5 8v11a1.5 1.5 0 0 1-1.5 1.5H6.9A1.4 1.4 0 0 1 5.5 19V4.9A1.4 1.4 0 0 1 6.9 3.5M9 12.2h6M9 15.8h4');
export const ChatGlyph = glyph('M20.5 11.6a8 8 0 0 1-11.6 7.1L4 20l1.3-4.6A8 8 0 1 1 20.5 11.6Z');
export const AisGlyph = glyph('M5 3.8v14.4l3.7-3.5 2.8 5.7 2.7-1.3-2.6-5.5h5.2ZM18.5 3v4M16.5 5h4');
export const AppsGlyph = glyph('M8.5 15v-3M12 15V8.5M15.5 15v-4.5', <rect x={4} y={4} width={16} height={16} rx={4} />);
export const BoardsGlyph = glyph('M4.5 5h4v14h-4zM10 5h4v9h-4zM15.5 5h4v11.5h-4z');
export const HistoryGlyph = glyph('M12 7.5V12l3 2', <circle cx={12} cy={12} r={8.2} />);
export const FindGlyph = glyph('m15.6 15.6 4.6 4.6', <circle cx={10.8} cy={10.8} r={6.3} />);
export const TuneGlyph = glyph(
  'M4 7h8.9M17.1 7H20M4 17h2.9M11.1 17H20',
  <>
    <circle cx={15} cy={7} r={2.1} />
    <circle cx={9} cy={17} r={2.1} />
  </>,
);
export const SettingsGlyph = glyph(
  'M10.1 5.7L10.4 3.1A9 9 0 0 1 13.6 3.1L13.9 5.7A6.6 6.6 0 0 1 16.5 7.2L18.9 6.2A9 9 0 0 1 20.5 8.9L18.4 10.5A6.6 6.6 0 0 1 18.4 13.5L20.5 15.1A9 9 0 0 1 18.9 17.8L16.5 16.8A6.6 6.6 0 0 1 13.9 18.3L13.6 20.9A9 9 0 0 1 10.4 20.9L10.1 18.3A6.6 6.6 0 0 1 7.5 16.8L5.1 17.8A9 9 0 0 1 3.5 15.1L5.6 13.5A6.6 6.6 0 0 1 5.6 10.5L3.5 8.9A9 9 0 0 1 5.1 6.2L7.5 7.2A6.6 6.6 0 0 1 10.1 5.7Z',
  <circle cx={12} cy={12} r={2.7} />,
);
export const ProjectsGlyph = glyph(
  '',
  <>
    <rect x={4} y={4} width={7} height={9} rx={1.6} />
    <rect x={13} y={4} width={7} height={5} rx={1.6} />
    <rect x={13} y={11} width={7} height={9} rx={1.6} />
    <rect x={4} y={15} width={7} height={5} rx={1.6} />
  </>,
);
export const UpdateGlyph = glyph('M12 16V8.4M8.5 11.7 12 8.2l3.5 3.5', <circle cx={12} cy={12} r={8.2} />);
export const PlusGlyph = glyph('M12 5v14M5 12h14');
