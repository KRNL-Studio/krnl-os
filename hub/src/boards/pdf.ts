/* A one-page PDF that shows one picture (KOB-108): what Download as PDF on a board saves. Written by hand
   because it is five objects, and a PDF library would be most of the board page's weight. */

const encoder = new TextEncoder();

/** Points with at most two decimals, the way a PDF writes numbers. */
const num = (n: number) => String(Math.round(n * 100) / 100);

/** A text string any reader shows as written, whatever the alphabet: UTF-16 with its byte order mark, as hex. */
function textString(text: string) {
  let hex = 'FEFF';
  for (let i = 0; i < text.length; i++) hex += text.charCodeAt(i).toString(16).padStart(4, '0').toUpperCase();
  return `<${hex}>`;
}

/** zlib, which is what a PDF's FlateDecode reads. */
async function deflate(bytes: Uint8Array<ArrayBuffer>) {
  const stream = new Blob([bytes]).stream().pipeThrough(new CompressionStream('deflate'));
  return new Uint8Array(await new Response(stream).arrayBuffer());
}

export type PdfPicture = {
  /** The picture's pixels, three bytes (red, green, blue) each, row by row from the top. */
  rgb: Uint8Array<ArrayBuffer>;
  pixelsWide: number;
  pixelsHigh: number;
  /** The page's size in points, which the picture fills. */
  width: number;
  height: number;
  title: string;
};

export async function imagePdf({ rgb, pixelsWide, pixelsHigh, width, height, title }: PdfPicture): Promise<Blob> {
  if (rgb.length !== pixelsWide * pixelsHigh * 3) throw new Error('The picture is not the size it says');
  const image = await deflate(rgb);
  const draw = encoder.encode(`q ${num(width)} 0 0 ${num(height)} 0 0 cm /Im0 Do Q`);
  const parts: Uint8Array[] = [];
  const offsets: number[] = [];
  let at = 0;
  const put = (part: string | Uint8Array) => {
    const bytes = typeof part === 'string' ? encoder.encode(part) : part;
    parts.push(bytes);
    at += bytes.length;
  };
  const object = (body: string, stream?: Uint8Array) => {
    offsets.push(at);
    put(`${offsets.length} 0 obj\n${body}\n`);
    if (stream) {
      put('stream\n');
      put(stream);
      put('\nendstream\n');
    }
    put('endobj\n');
  };

  // The second line's bytes above 127 tell a reader the file is binary.
  put('%PDF-1.4\n%âãÏÓ\n');
  object('<< /Type /Catalog /Pages 2 0 R >>');
  object('<< /Type /Pages /Kids [3 0 R] /Count 1 >>');
  object(
    `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${num(width)} ${num(height)}] /Resources << /XObject << /Im0 4 0 R >> >> /Contents 5 0 R >>`,
  );
  object(
    `<< /Type /XObject /Subtype /Image /Width ${pixelsWide} /Height ${pixelsHigh} /ColorSpace /DeviceRGB /BitsPerComponent 8 /Filter /FlateDecode /Length ${image.length} >>`,
    image,
  );
  object(`<< /Length ${draw.length} >>`, draw);
  object(`<< /Title ${textString(title)} /Producer (KRNL OS) >>`);
  const xref = at;
  put(`xref\n0 ${offsets.length + 1}\n0000000000 65535 f \n`);
  for (const o of offsets) put(`${String(o).padStart(10, '0')} 00000 n \n`);
  put(
    `trailer\n<< /Size ${offsets.length + 1} /Root 1 0 R /Info ${offsets.length} 0 R >>\nstartxref\n${xref}\n%%EOF\n`,
  );
  return new Blob(parts as BlobPart[], { type: 'application/pdf' });
}
