/**
 * The KRNL fingerprint on its dark tile: one source for the logo in the app (Logo.tsx) and every
 * icon file (scripts/brand-assets.ts). The ridges are KRNL's own, traced in the krnl-studio repo
 * (packages/ui/src/blocks/KrnlMark.tsx) on a 200 x 232 grid; here they sit centred on a 100 tile.
 */
export const MARK = {
  tile: '#1f1f1e',
  ridge: '#e7e7e6',
  accent: '#ea4711',
  radius: 22.5,
  stroke: 13.5,
  /** Fits the fingerprint's 200 x 232 grid inside the 100 tile, centred. */
  place: 'translate(17 10.7) scale(0.34)',
  ridges: [
    'M18 71Q18 86 17 93Q15 100 14 103Q12 107 9 109L6 111',
    'M174 162Q150 149 143 141Q135 133 133 129Q131 125 127 115Q123 105 121 86Q119 67 117 60Q115 54 110 48Q104 41 97 38Q90 35 85 35Q80 34 74 35Q67 36 62 38Q57 40 52 44Q47 48 44 55Q40 62 40 77Q39 92 36 102Q34 112 29 119Q24 127 19 130Q15 133 12 135L8 136',
    'M80 79Q80 101 79 107Q78 113 76 121Q74 129 71 135Q68 141 64 147Q60 153 55 157Q51 162 40 169L29 177',
    'M143 194Q125 182 118 175Q111 168 104 159Q98 150 95 149Q92 147 90 149Q87 150 81 159Q75 167 70 171Q66 176 56 183L46 191',
    'M115 205Q98 187 95 186Q92 184 90 185Q87 186 82 192Q78 197 73 201L68 205',
    'M160 179Q142 169 134 161Q126 154 117 141Q108 128 105 117L101 106',
    'M185 141Q171 134 166 130Q162 127 156 120Q150 113 148 106Q145 100 145 86Q144 73 142 64Q140 54 135 46Q130 37 124 32L118 26',
    'M188 118Q177 111 173 105Q168 100 167 97Q166 94 166 82Q165 70 163 63Q162 56 157 49L153 42',
  ],
  /** The one orange ridge, ending in its dot. */
  accentRidge:
    'M100 85Q98 67 94 63Q91 58 85 57Q80 55 76 56Q72 57 70 58Q67 60 64 65Q61 70 60 88Q58 105 54 116Q51 128 47 134Q44 139 40 142Q37 146 26 152L16 158',
  dot: { cx: 100, cy: 85, r: 10 },
} as const;

type MarkOptions = {
  /** `tile` is the rounded app icon, `square` fills the canvas (iOS and Android round it themselves), `bare` has no tile. */
  shape?: 'tile' | 'square' | 'bare';
  /** The ridges' colour. Defaults to off-white on a tile and the tile's ink without one. */
  ridge?: string;
  /** The accent ridge and dot. Defaults to orange; pass the ridge colour for a one-colour mark. */
  accent?: string;
  size?: number;
};

/** The mark as a standalone SVG file. */
export function markSvg({ shape = 'tile', ridge, accent = MARK.accent, size }: MarkOptions = {}): string {
  const fg = ridge ?? (shape === 'bare' ? MARK.tile : MARK.ridge);
  const box = shape === 'bare' ? '12 12 76 76' : '0 0 100 100';
  const dims = size ? ` width="${size}" height="${size}"` : '';
  const tile =
    shape === 'tile'
      ? `<rect width="100" height="100" rx="${MARK.radius}" fill="${MARK.tile}"/>` +
        `<rect x="0.75" y="0.75" width="98.5" height="98.5" rx="21.8" fill="none" stroke="#fff" stroke-opacity="0.1" stroke-width="1.5"/>`
      : shape === 'square'
        ? `<rect width="100" height="100" fill="${MARK.tile}"/>`
        : '';
  return (
    `<svg xmlns="http://www.w3.org/2000/svg" viewBox="${box}"${dims}>${tile}` +
    `<g transform="${MARK.place}" fill="none" stroke-width="${MARK.stroke}" stroke-linecap="round" stroke-linejoin="round">` +
    `<g stroke="${fg}">${MARK.ridges.map((d) => `<path d="${d}"/>`).join('')}</g>` +
    `<path d="${MARK.accentRidge}" stroke="${accent}"/>` +
    `<circle cx="${MARK.dot.cx}" cy="${MARK.dot.cy}" r="${MARK.dot.r}" fill="${accent}" stroke="none"/></g></svg>`
  );
}
