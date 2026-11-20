//! Streaming HTTP content decoding for the outbound client and link previews.

use anyhow::bail;
use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use flate2::{Decompress, FlushDecompress, Status};

/// The most content codings a response may name. undici lib/web/fetch/index.js:2235
const MAX_CODINGS: usize = 5;
/// The size of the buffer Node's zlib writes into (`zlib.constants.Z_DEFAULT_CHUNK`).
const ZLIB_CHUNK: usize = 16 * 1024;

/// The decoders a body goes through in turn, as undici pipes it through Node's.
pub(crate) struct Decoding(Vec<Stage>);

impl Decoding {
    /// How the body is decoded, from its Content-Encoding: the codings undone last first. A coding
    /// undici does not know, an empty one among them, means the body is read as it came; more than
    /// five is a failure. undici lib/web/fetch/index.js:2226-2270
    ///
    /// undici also knows `zstd` (Node 24 has it), which it never asks for; here it is a coding not
    /// known, and such a body is read as it came.
    pub(crate) fn from_header(header: &[u8]) -> anyhow::Result<Self> {
        if header.is_empty() {
            return Ok(Decoding(Vec::new()));
        }
        let names: Vec<&[u8]> = header.split(|&b| b == b',').collect();
        if names.len() > MAX_CODINGS {
            bail!("too many content-encodings in response: {}, maximum allowed is {MAX_CODINGS}", names.len());
        }
        let mut stages = Vec::new();
        for name in names.iter().rev() {
            let coding = match &latin1_trim(name).to_ascii_lowercase()[..] {
                b"gzip" | b"x-gzip" => Coding::Gzip(None),
                b"deflate" => Coding::Deflate(None),
                b"br" => Coding::Brotli(Box::new(BrotliState::new(
                    StandardAlloc::default(),
                    StandardAlloc::default(),
                    StandardAlloc::default(),
                ))),
                _ => return Ok(Decoding(Vec::new())),
            };
            stages.push(Stage { coding, out: vec![0; ZLIB_CHUNK], offset: 0, ended: false });
        }
        Ok(Decoding(stages))
    }

    /// Feed the decoded pieces to `emit` as they are produced. False stops the entire chain.
    pub(crate) fn write(
        &mut self,
        data: &[u8],
        mut emit: impl FnMut(&[u8]) -> anyhow::Result<bool>,
    ) -> anyhow::Result<bool> {
        decode(&mut self.0, data, &mut emit)
    }
}

fn decode(
    stages: &mut [Stage],
    data: &[u8],
    emit: &mut impl FnMut(&[u8]) -> anyhow::Result<bool>,
) -> anyhow::Result<bool> {
    let Some((stage, rest)) = stages.split_first_mut() else { return emit(data) };
    stage.write(data, |piece| decode(rest, piece, emit))
}

/// JavaScript's `trim` on a Latin-1 string: the white space it drops that Latin-1 has.
fn latin1_trim(b: &[u8]) -> &[u8] {
    let space = |c: &u8| matches!(c, b'\t' | b'\n' | 0x0B | 0x0C | b'\r' | b' ' | 0xA0);
    let start = b.iter().position(|c| !space(c)).unwrap_or(b.len());
    let end = b.iter().rposition(|c| !space(c)).map_or(start, |i| i + 1);
    &b[start..end]
}

/// One of Node's decompressing streams, with the lenient flush undici asks for (`Z_SYNC_FLUSH`,
/// `BROTLI_OPERATION_FLUSH`), so a body cut short is decoded as far as it goes and is not a failure.
/// It writes into a 16 KiB buffer and hands on what each step wrote, a new buffer once one is full,
/// as node:zlib does. Once its stream has ended, anything more is dropped.
struct Stage {
    coding: Coding,
    out: Vec<u8>,
    offset: usize,
    ended: bool,
}

enum Coding {
    /// `zlib.createGunzip`, made on the first byte.
    Gzip(Option<Decompress>),
    /// undici's `createInflate`: zlib's format if the first byte says so, raw deflate if not.
    Deflate(Option<Decompress>),
    Brotli(Box<BrotliState<StandardAlloc, StandardAlloc, StandardAlloc>>),
}

impl Stage {
    fn write(&mut self, mut input: &[u8], mut emit: impl FnMut(&[u8]) -> anyhow::Result<bool>) -> anyhow::Result<bool> {
        if self.ended || input.is_empty() {
            return Ok(true);
        }
        loop {
            let room = &mut self.out[self.offset..];
            let (used, made, done) = match &mut self.coding {
                Coding::Gzip(z) => {
                    let z = z.get_or_insert_with(|| Decompress::new_gzip(15));
                    let (mut used, mut made, mut status) = inflate(z, input, room)?;
                    // node_zlib.cc: what follows a gzip member is another one, unless it starts with
                    // a zero byte, which is padding. So a member's end is not the stream's: the next
                    // may come with the next piece, and only input left over ends it.
                    while status == Status::StreamEnd && used < input.len() && input[used] != 0 {
                        *z = Decompress::new_gzip(15);
                        let (u, m, s) = inflate(z, &input[used..], &mut room[made..])?;
                        (used, made, status) = (used + u, made + m, s);
                    }
                    (used, made, false)
                }
                Coding::Deflate(z) => {
                    let z = z.get_or_insert_with(|| Decompress::new((input[0] & 0x0F) == 0x08));
                    let (used, made, status) = inflate(z, input, room)?;
                    (used, made, status == Status::StreamEnd)
                }
                Coding::Brotli(state) => {
                    let (mut available_in, mut input_offset) = (input.len(), 0);
                    let (mut available_out, mut output_offset, mut total) = (room.len(), 0, 0);
                    let result = BrotliDecompressStream(
                        &mut available_in,
                        &mut input_offset,
                        input,
                        &mut available_out,
                        &mut output_offset,
                        room,
                        &mut total,
                        state,
                    );
                    if matches!(result, BrotliResult::ResultFailure) {
                        bail!("Decompression failed");
                    }
                    (input_offset, output_offset, matches!(result, BrotliResult::ResultSuccess))
                }
            };
            if made > 0 && !emit(&self.out[self.offset..self.offset + made])? {
                return Ok(false);
            }
            self.offset += made;
            input = &input[used..];
            let full = self.offset == ZLIB_CHUNK;
            if full {
                self.offset = 0;
            }
            if done {
                self.ended = true;
            }
            // node:zlib processCallback: a full buffer means more may be waiting; input left over with
            // room to spare means the stream has ended.
            if full && !self.ended {
                continue;
            }
            if !input.is_empty() {
                self.ended = true;
            }
            return Ok(true);
        }
    }
}

/// One step of zlib's inflate: input used, output made, and how it stands.
fn inflate(z: &mut Decompress, input: &[u8], out: &mut [u8]) -> anyhow::Result<(usize, usize, Status)> {
    let (before_in, before_out) = (z.total_in(), z.total_out());
    let status = z.decompress(input, out, FlushDecompress::Sync)?;
    Ok(((z.total_in() - before_in) as usize, (z.total_out() - before_out) as usize, status))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_response_names_five_codings_at_most_and_unknown_ones_leave_it_as_it_came() {
        assert_eq!(Decoding::from_header(b"gzip, br").unwrap().0.len(), 2);
        assert_eq!(Decoding::from_header(b"gzip,gzip,gzip,gzip,gzip").unwrap().0.len(), 5);
        assert!(Decoding::from_header(b"a,b,c,d,e,f").is_err());
        for header in [&b""[..], b"identity", b"gzip, identity", b"zstd", b"gzip,", b"g zip"] {
            assert!(Decoding::from_header(header).unwrap().0.is_empty(), "{}", String::from_utf8_lossy(header));
        }
        assert_eq!(latin1_trim(b"\t \xa0gzip\x0b\x0c "), b"gzip");
    }
}
