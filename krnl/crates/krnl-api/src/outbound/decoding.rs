//! Streaming HTTP content decoding for the outbound client and link previews.

use brotli_decompressor::{BrotliDecompressStream, BrotliResult, BrotliState, StandardAlloc};
use flate2::{Decompress, FlushDecompress, Status};

use super::{failed, Failure};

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
    pub(crate) fn from_header(header: &[u8], limit: usize) -> Result<Self, Failure> {
        if header.is_empty() {
            return Ok(Decoding(Vec::new()));
        }
        let names: Vec<&[u8]> = header.split(|&b| b == b',').collect();
        if names.len() > MAX_CODINGS {
            return Err(failed(format_args!(
                "too many content-encodings in response: {}, maximum allowed is {MAX_CODINGS}",
                names.len()
            )));
        }
        let mut stages = Vec::new();
        for (index, name) in names.iter().enumerate().rev() {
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
            // An intermediate body can be slightly larger than its decoded contents due to framing.
            let limit = if index == 0 { limit } else { limit.saturating_add(ZLIB_CHUNK) };
            stages.push(Stage { coding, out: vec![0; ZLIB_CHUNK], offset: 0, produced: 0, limit, ended: false });
        }
        Ok(Decoding(stages))
    }

    /// Let link previews see the first whole chunk that crosses their HTML cutoff, so they can
    /// discard that chunk and keep the preceding ones.
    pub(crate) fn with_final_chunk(mut self) -> Self {
        if let Some(stage) = self.0.last_mut() {
            stage.limit = stage.limit.saturating_add(ZLIB_CHUNK);
        }
        self
    }

    /// Feed the decoded pieces to `emit`. False means a decoder or the reader has ended the body.
    pub(crate) fn write(
        &mut self,
        data: &[u8],
        mut emit: impl FnMut(&[u8]) -> Result<bool, Failure>,
    ) -> Result<bool, Failure> {
        decode(&mut self.0, data, &mut emit)
    }
}

fn decode(
    stages: &mut [Stage],
    data: &[u8],
    emit: &mut impl FnMut(&[u8]) -> Result<bool, Failure>,
) -> Result<bool, Failure> {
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
/// as node:zlib does. A stream end propagates back through the chain to the body reader.
struct Stage {
    coding: Coding,
    out: Vec<u8>,
    offset: usize,
    produced: usize,
    limit: usize,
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
    fn write(
        &mut self,
        mut input: &[u8],
        mut emit: impl FnMut(&[u8]) -> Result<bool, Failure>,
    ) -> Result<bool, Failure> {
        if self.ended || input.is_empty() {
            return Ok(!self.ended);
        }
        loop {
            let remaining = self.limit.saturating_sub(self.produced);
            // One extra byte detects overflow, even when the permitted output filled a buffer.
            let room = (ZLIB_CHUNK - self.offset).min(remaining.saturating_add(1));
            let room = &mut self.out[self.offset..self.offset + room];
            let (used, made, done) = match &mut self.coding {
                Coding::Gzip(z) => {
                    let z = z.get_or_insert_with(|| Decompress::new_gzip(15));
                    let (mut used, mut made, mut status) = inflate(z, input, room)?;
                    // node_zlib.cc: what follows a gzip member is another one, unless it starts with
                    // a zero byte, which is padding. So a member's end is not the stream's: the next
                    // may come with the next piece, and padding ends it.
                    while status == Status::StreamEnd && used < input.len() && input[used] != 0 && made < room.len() {
                        *z = Decompress::new_gzip(15);
                        let (u, m, s) = inflate(z, &input[used..], &mut room[made..])?;
                        (used, made, status) = (used + u, made + m, s);
                    }
                    (used, made, status == Status::StreamEnd && input.get(used) == Some(&0))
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
                        return Err(failed("Decompression failed"));
                    }
                    (input_offset, output_offset, matches!(result, BrotliResult::ResultSuccess))
                }
            };
            self.produced = self.produced.saturating_add(made);
            if made > remaining {
                return Err(Failure::TooLarge);
            }
            if made > 0 && !emit(&self.out[self.offset..self.offset + made])? {
                self.ended = true;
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
            return Ok(!self.ended);
        }
    }
}

/// One step of zlib's inflate: input used, output made, and how it stands.
fn inflate(z: &mut Decompress, input: &[u8], out: &mut [u8]) -> Result<(usize, usize, Status), Failure> {
    let (before_in, before_out) = (z.total_in(), z.total_out());
    let status = z.decompress(input, out, FlushDecompress::Sync).map_err(failed)?;
    Ok(((z.total_in() - before_in) as usize, (z.total_out() - before_out) as usize, status))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;

    fn gzip(input: &[u8]) -> Vec<u8> {
        let mut encoder = flate2::write::GzEncoder::new(Vec::new(), flate2::Compression::fast());
        encoder.write_all(input).unwrap();
        encoder.finish().unwrap()
    }

    #[test]
    fn a_response_names_five_codings_at_most_and_unknown_ones_leave_it_as_it_came() {
        assert_eq!(Decoding::from_header(b"gzip, br", 100).unwrap().0.len(), 2);
        assert_eq!(Decoding::from_header(b"gzip,gzip,gzip,gzip,gzip", 100).unwrap().0.len(), 5);
        assert!(Decoding::from_header(b"a,b,c,d,e,f", 100).is_err());
        for header in [&b""[..], b"identity", b"gzip, identity", b"zstd", b"gzip,", b"g zip"] {
            assert!(Decoding::from_header(header, 100).unwrap().0.is_empty(), "{}", String::from_utf8_lossy(header));
        }
        assert_eq!(latin1_trim(b"\t \xa0gzip\x0b\x0c "), b"gzip");
    }

    #[test]
    fn five_gzip_layers_cap_intermediate_output_even_when_the_final_layer_emits_nothing() {
        let limit = 2 * ZLIB_CHUNK;
        // The innermost decoder receives empty gzip members, so its output never hits the cap.
        let mut wire = gzip(b"").repeat(4 * ZLIB_CHUNK / 10);
        for _ in 0..4 {
            wire = gzip(&wire);
        }
        assert!(wire.len() < 3 * 1024);
        let mut decoding = Decoding::from_header(b"gzip, gzip, gzip, gzip, gzip", limit).unwrap();
        assert_eq!(decoding.write(&wire, |_| panic!("empty members produce no bytes")), Err(Failure::TooLarge));
        assert_eq!(decoding.0[3].produced, limit + ZLIB_CHUNK + 1);
        assert_eq!(decoding.0[4].produced, 0);
        assert!(decoding.0.iter().all(|stage| stage.produced <= stage.limit + 1));
    }

    #[test]
    fn two_gzip_layers_decode_under_the_limit_with_room_for_framing() {
        let plain = b"some data";
        let inner = gzip(plain);
        let wire = gzip(&inner);
        let mut decoding = Decoding::from_header(b"gzip, gzip", plain.len() + 1).unwrap();
        let mut decoded = Vec::new();
        for piece in wire.chunks(7) {
            assert!(decoding
                .write(piece, |bytes| {
                    decoded.extend_from_slice(bytes);
                    Ok(true)
                })
                .unwrap());
        }
        assert_eq!(decoded, plain);
        assert_eq!(decoding.0[0].produced, inner.len());
    }
}
