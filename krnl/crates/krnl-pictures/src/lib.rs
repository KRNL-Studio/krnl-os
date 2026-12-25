//! Smaller copies of pictures, for the size they are shown at. No IO.
//!
//! A crate of its own so that a debug build can compile it for speed (`Cargo.toml` of the workspace): it touches every
//! pixel, and without that a copy that takes 20 ms takes seconds, in every test that shows a picture.

use std::io::Cursor;

/// A picture larger than this is left whole: reading one takes memory by its size.
const PIXELS: u64 = 50_000_000;
/// The most pixels held while a copy is made, at up to 6 bytes each. A copy that needs more is not made. It is a quarter
/// of the largest picture, so that a photo of any size can have a copy up to half as wide as it is.
const HELD_PIXELS: u64 = 13_000_000;

/// The box a picture is shown in, in the screen's pixels. One that is as tall as its picture needs has no height.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Shown {
    pub width: u32,
    pub height: Option<u32>,
}

/// A JPEG or a PNG, as its picture was.
#[derive(Clone)]
pub struct Smaller {
    pub bytes: Vec<u8>,
    pub content_type: &'static str,
}

/// A copy of the picture for the size it is shown at, or none when it is best sent whole.
pub fn smaller(bytes: &[u8], shown: Shown) -> Option<Smaller> {
    let (bytes, content_type) = match bytes {
        [0xff, 0xd8, ..] => (jpeg(bytes, shown)?, "image/jpeg"),
        [0x89, b'P', b'N', b'G', ..] => (png(bytes, shown)?, "image/png"),
        _ => return None,
    };
    Some(Smaller { bytes, content_type })
}

/// The size of the copy: as wide as the picture is shown, or a little more where that keeps its shape. A page lays a
/// picture out by its shape, so a copy a hair taller would move what is under it. None when it would hardly be smaller.
fn fit((w, h): (u32, u32), shown: Shown) -> Option<(u32, u32)> {
    if w == 0 || h == 0 || pixels(w, h) > PIXELS {
        return None;
    }
    let shape = f64::from(h) / f64::from(w);
    let width = f64::from(shown.width);
    let width = match shown.height {
        Some(height) => width.min((f64::from(height) / shape).ceil()),
        // A very wide one may be cut at its sides to fill its place, so it is made tall enough for a place half as tall
        // as it is wide.
        None => width.max((width / 2.0 / shape).ceil()),
    } as u32;
    if w <= width + width / 4 {
        return None;
    }
    let height = |wide: u32| f64::from(wide) * shape;
    let off = |wide: u32| ((height(wide).round().max(1.0) - height(wide)) / height(wide)).abs();
    let wide = (width..=width + width / 8).min_by(|&a, &b| off(a).total_cmp(&off(b)))?;
    Some((wide, height(wide).round().max(1.0) as u32))
}

fn pixels(w: u32, h: u32) -> u64 {
    u64::from(w) * u64::from(h)
}

fn jpeg(bytes: &[u8], shown: Shown) -> Option<Vec<u8>> {
    let mut from = jpeg_decoder::Decoder::new(bytes);
    from.read_info().ok()?;
    let info = from.info()?;
    let (channels, colour) = match info.pixel_format {
        jpeg_decoder::PixelFormat::L8 => (1, jpeg_encoder::ColorType::Luma),
        jpeg_decoder::PixelFormat::RGB24 => (3, jpeg_encoder::ColorType::Rgb),
        _ => return None,
    };
    let (w, h) = (u32::from(info.width), u32::from(info.height));
    // A camera held on its side keeps the picture lying down, and says how to turn it. The copy says the same.
    let turn = from.exif_data().and_then(orientation).unwrap_or(1);
    let (tw, th) = if turn >= 5 { fit((h, w), shown).map(|(h, w)| (w, h)) } else { fit((w, h), shown) }?;
    // The decoder can leave out detail that would only be averaged away, which takes a fraction of the time and memory.
    let least = |n: u32| u16::try_from(n + 8).unwrap_or(u16::MAX);
    let (sw, sh) = from.scale(least(tw), least(th)).ok()?;
    // A progressive one gives nothing until its end, so all of it is held beside what is read of it.
    let all = if info.coding_process == jpeg_decoder::CodingProcess::DctSequential { 0 } else { pixels(w, h) };
    if all + pixels(sw.into(), sh.into()) > HELD_PIXELS {
        return None;
    }
    let read = from.decode().ok()?;
    let (sw, sh) = (usize::from(sw), usize::from(sh));
    let mut to = Shrink::new((sw, sh), ((tw as usize).min(sw), (th as usize).min(sh)), channels, false);
    read.chunks_exact(sw * channels).for_each(|row| to.row(row));
    drop(read);

    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, 90);
    if let Some(profile) = from.icc_profile() {
        encoder.add_icc_profile(&profile).ok()?;
    }
    if turn != 1 {
        let mut exif = *b"Exif\0\0MM\0*\0\0\0\x08\0\x01\x01\x12\0\x03\0\0\0\x01\0\0\0\0\0\0\0\0";
        exif[25] = turn;
        encoder.add_app_segment(1, exif.to_vec()).ok()?;
    }
    let (w, h) = to.to;
    encoder.encode(&to.out, u16::try_from(w).ok()?, u16::try_from(h).ok()?, colour).ok()?;
    Some(out)
}

/// How a photo says it is to be turned (1 to 8), from its Exif data.
fn orientation(exif: &[u8]) -> Option<u8> {
    let little = exif.starts_with(b"II");
    let number = |at: usize, len: usize| {
        let bytes = exif.get(at..at.checked_add(len)?)?;
        let add = |n: usize, b: &u8| n << 8 | usize::from(*b);
        Some(if little { bytes.iter().rev().fold(0, add) } else { bytes.iter().fold(0, add) })
    };
    let table = number(4, 4)?;
    let entry = (0..number(table, 2)?).map(|i| table + 2 + i * 12).find(|&at| number(at, 2) == Some(0x0112))?;
    u8::try_from(number(entry + 8, 2)?).ok().filter(|o| (1..=8).contains(o))
}

fn png(bytes: &[u8], shown: Shown) -> Option<Vec<u8>> {
    let mut from = png::Decoder::new(Cursor::new(bytes));
    from.set_transformations(png::Transformations::normalize_to_color8());
    let mut from = from.read_info().ok()?;
    let info = from.info();
    if info.interlaced || info.animation_control.is_some() {
        return None;
    }
    let (w, h) = (info.width, info.height);
    let (tw, th) = fit((w, h), shown)?;
    // It is read a row at a time, so only the copy is ever held.
    if pixels(tw, th) > HELD_PIXELS {
        return None;
    }
    let mut said = png::Info::with_size(tw, th);
    // Colours mean what they meant in the whole picture: a Mac's screenshots carry the screen's profile.
    said.srgb = info.srgb;
    said.source_gamma = info.source_gamma;
    said.source_chromaticities = info.source_chromaticities;
    said.coding_independent_code_points = info.coding_independent_code_points;
    said.icc_profile = info.icc_profile.as_ref().map(|p| p.to_vec().into());
    said.exif_metadata = info.exif_metadata.as_ref().map(|e| e.to_vec().into());
    let (colour, depth) = from.output_color_type();
    said.color_type = colour;
    said.bit_depth = depth;
    let alpha = matches!(colour, png::ColorType::GrayscaleAlpha | png::ColorType::Rgba);
    let mut to = Shrink::new((w as usize, h as usize), (tw as usize, th as usize), colour.samples(), alpha);
    while let Some(row) = from.next_row().ok()? {
        to.row(row.data());
    }
    let mut out = Vec::new();
    let mut writer = png::Encoder::with_info(&mut out, said).ok()?;
    // It is made for one page to read once.
    writer.set_compression(png::Compression::Fast);
    let mut writer = writer.write_header().ok()?;
    writer.write_image_data(&to.out).ok()?;
    writer.finish().ok()?;
    Some(out)
}

/// Makes a picture smaller, a row at a time: each new pixel is the average of the part of the picture it covers.
struct Shrink {
    from: (usize, usize),
    to: (usize, usize),
    channels: usize,
    /// The last channel says how solid a pixel is, and a clear pixel's colour counts for nothing.
    alpha: bool,
    /// For each pixel across, the new one it falls on, and how much of that one and of the next it makes up.
    across: Vec<(usize, f32, f32)>,
    /// The rows read since the last new one was finished, added up as wide as they came.
    sum: Vec<f32>,
    read: usize,
    out: Vec<u8>,
}

impl Shrink {
    /// Never larger: `to` is at most `from` each way.
    fn new(from: (usize, usize), to: (usize, usize), channels: usize, alpha: bool) -> Self {
        let across = (0..from.0).map(|x| shares(x, from.0, to.0)).collect();
        let sum = vec![0.0; from.0 * channels];
        Self { from, to, channels, alpha, across, sum, read: 0, out: Vec::with_capacity(to.0 * to.1 * channels) }
    }

    fn row(&mut self, row: &[u8]) {
        let (into, here, next) = shares(self.read, self.from.1, self.to.1);
        self.add(row, here);
        self.read += 1;
        // The last part of the new row, or a pixel row that falls on two of them.
        if next > 0.0 || shares(self.read, self.from.1, self.to.1).0 > into {
            self.write();
            self.add(row, next);
        }
    }

    fn add(&mut self, row: &[u8], share: f32) {
        if !self.alpha {
            self.sum.iter_mut().zip(row).for_each(|(sum, &value)| *sum += f32::from(value) * share);
            return;
        }
        let last = self.channels - 1;
        for (sum, pixel) in self.sum.chunks_exact_mut(self.channels).zip(row.chunks_exact(self.channels)) {
            let solid = f32::from(pixel[last]) * share;
            for n in 0..last {
                sum[n] += f32::from(pixel[n]) * solid / 255.0;
            }
            sum[last] += solid;
        }
    }

    fn write(&mut self) {
        // One pixel more than there is, for what the last share of a row would add to: nothing.
        let mut new = vec![0.0_f32; (self.to.0 + 1) * self.channels];
        for (pixel, &(into, here, next)) in self.sum.chunks_exact(self.channels).zip(&self.across) {
            let new = &mut new[into * self.channels..][..2 * self.channels];
            for (n, value) in pixel.iter().enumerate() {
                new[n] += value * here;
                new[n + self.channels] += value * next;
            }
        }
        for pixel in new[..self.to.0 * self.channels].chunks_exact_mut(self.channels) {
            if self.alpha {
                let solid = (pixel[self.channels - 1] / 255.0).max(f32::MIN_POSITIVE);
                pixel[..self.channels - 1].iter_mut().for_each(|value| *value /= solid);
            }
            // Rounded, and never past the ends.
            self.out.extend(pixel.iter().map(|value| (value + 0.5) as u8));
        }
        self.sum.fill(0.0);
    }
}

/// The new pixel the old one at `x` falls on, how much of it that makes up, and how much of the one after it.
fn shares(x: usize, from: usize, to: usize) -> (usize, f32, f32) {
    // In whole parts, so that a row's shares always add up: an old pixel is `to` parts long, a new one `from`.
    let (start, end) = (x * to, (x + 1) * to);
    let into = start / from;
    let cut = end.min((into + 1) * from);
    (into, (cut - start) as f32 / from as f32, (end - cut) as f32 / from as f32)
}

#[cfg(test)]
mod tests;
