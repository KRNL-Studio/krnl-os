use super::*;

type Pixel = [u8; 4];
const RED: Pixel = [200, 40, 40, 255];
const BLUE: Pixel = [40, 40, 200, 255];

fn wide(width: u32) -> Shown {
    Shown { width, height: None }
}

/// A picture that is red on its left and blue on its right.
fn drawn(w: u32, h: u32, channels: usize) -> Vec<u8> {
    let pixel = |x: u32| if x < w / 2 { RED } else { BLUE };
    (0..h).flat_map(|_| (0..w).flat_map(|x| pixel(x).into_iter().take(channels))).collect()
}

fn photo(w: u16, h: u16, with: impl FnOnce(&mut jpeg_encoder::Encoder<&mut Vec<u8>>)) -> Vec<u8> {
    let mut out = Vec::new();
    let mut encoder = jpeg_encoder::Encoder::new(&mut out, 90);
    with(&mut encoder);
    encoder.encode(&drawn(w.into(), h.into(), 3), w, h, jpeg_encoder::ColorType::Rgb).unwrap();
    out
}

fn drawing(w: u32, h: u32, pixels: &[u8], with: impl FnOnce(&mut png::Info<'static>)) -> Vec<u8> {
    let mut info = png::Info::with_size(w, h);
    info.color_type = png::ColorType::Rgba;
    with(&mut info);
    let mut out = Vec::new();
    let mut writer = png::Encoder::with_info(&mut out, info).unwrap().write_header().unwrap();
    writer.write_image_data(pixels).unwrap();
    writer.finish().unwrap();
    out
}

fn read_photo(bytes: &[u8]) -> (u32, u32, Vec<u8>) {
    let mut from = jpeg_decoder::Decoder::new(bytes);
    let pixels = from.decode().unwrap();
    let info = from.info().unwrap();
    (info.width.into(), info.height.into(), pixels)
}

fn read_drawing(bytes: &[u8]) -> (png::Info<'static>, Vec<u8>) {
    let mut from = png::Decoder::new(Cursor::new(bytes)).read_info().unwrap();
    let mut pixels = vec![0; from.output_buffer_size().unwrap()];
    from.next_frame(&mut pixels).unwrap();
    let info = from.info();
    let mut said = png::Info::with_size(info.width, info.height);
    said.icc_profile = info.icc_profile.as_ref().map(|p| p.to_vec().into());
    (said, pixels)
}

/// Within what a JPEG rounds away.
fn near(a: &[u8], b: Pixel) -> bool {
    a.iter().zip(b).all(|(a, b)| a.abs_diff(b) < 12)
}

#[test]
fn a_photo_is_made_about_as_wide_as_it_is_shown_and_keeps_its_shape_and_colours() {
    let whole = photo(2400, 1700, |_| {});
    for width in [40, 332, 600, 1200] {
        let copy = smaller(&whole, wide(width)).unwrap();
        assert_eq!(copy.content_type, "image/jpeg");
        let (w, h, pixels) = read_photo(&copy.bytes);
        assert!((width..=width + width / 8).contains(&w), "{width}: {w}");
        // A card's height is measured from its picture, so the shape may be off by less than a pixel.
        assert!((f64::from(w) * 1700.0 / 2400.0 - f64::from(h)).abs() < 0.5, "{width}: {w} by {h}");
        let at = |x: u32, y: u32| &pixels[((y * w + x) * 3) as usize..][..3];
        assert!(near(at(w / 4, h / 2), RED) && near(at(w * 3 / 4, h - 1), BLUE), "{width}");
        assert!(copy.bytes.len() < whole.len());
    }
}

#[test]
fn a_picture_shown_whole_in_a_box_is_made_no_taller_than_the_box_and_a_very_wide_one_can_fill_its_place() {
    let made = |w, h, shown| {
        let (w, h, _) = read_photo(&smaller(&photo(w, h, |_| {}), shown).unwrap().bytes);
        (w, h)
    };
    let (w, h) = made(1200, 2600, Shown { width: 896, height: Some(480) });
    assert!((480..=540).contains(&h) && w < 260, "{w} by {h}");
    let (w, h) = made(2400, 1700, Shown { width: 300, height: Some(480) });
    assert!((300..=338).contains(&w) && h < 240, "{w} by {h}");
    let (w, h) = made(4000, 500, wide(400));
    assert!((200..=225).contains(&h) && w >= 1600, "{w} by {h}");
}

#[test]
fn a_photo_held_on_its_side_is_measured_as_it_is_shown_and_still_says_how_to_turn_it() {
    // Little endian, as phones write it, with another entry before the one that counts.
    let exif =
        b"Exif\0\0II*\0\x08\0\0\0\x02\0\x0f\x01\x02\0\x01\0\0\0\0\0\0\0\x12\x01\x03\0\x01\0\0\0\x06\0\0\0\0\0\0\0";
    let whole = photo(2400, 1600, |e| e.add_app_segment(1, exif.to_vec()).unwrap());
    let copy = smaller(&whole, wide(400)).unwrap();
    // Shown upright it is 1,600 wide, so the copy is 400 wide once turned: 600 by 400 as it lies.
    let (w, h, _) = read_photo(&copy.bytes);
    assert!((400..=450).contains(&h) && w == h * 3 / 2, "{w} by {h}");
    let mut from = jpeg_decoder::Decoder::new(&*copy.bytes);
    from.read_info().unwrap();
    assert_eq!(from.exif_data().and_then(orientation), Some(6));
}

#[test]
fn a_copy_keeps_the_colour_profile_of_the_picture() {
    let profile = b"what the numbers mean on this screen".to_vec();
    let whole = photo(1200, 800, |e| e.add_icc_profile(&profile).unwrap());
    let copy = smaller(&whole, wide(300)).unwrap();
    let mut from = jpeg_decoder::Decoder::new(&*copy.bytes);
    from.decode().unwrap();
    assert_eq!(from.icc_profile(), Some(profile.clone()));

    let whole = drawing(1200, 800, &drawn(1200, 800, 4), |i| i.icc_profile = Some(profile.clone().into()));
    let (info, _) = read_drawing(&smaller(&whole, wide(300)).unwrap().bytes);
    assert_eq!(info.icc_profile.as_deref(), Some(&profile[..]));
}

#[test]
fn a_clear_part_of_a_drawing_stays_clear_and_does_not_tint_what_is_beside_it() {
    // One column in two is clear, over a green nobody sees.
    let pixels: Vec<u8> = (0..800 * 600).flat_map(|i| if i % 2 == 0 { RED } else { [0, 255, 0, 0] }).collect();
    let copy = smaller(&drawing(800, 600, &pixels, |_| {}), wide(200)).unwrap();
    assert_eq!(copy.content_type, "image/png");
    let (info, pixels) = read_drawing(&copy.bytes);
    assert_eq!((info.width, info.height), (200, 150));
    assert!(pixels.chunks_exact(4).all(|p| p[..3] == RED[..3] && p[3].abs_diff(128) <= 1), "{:?}", &pixels[..8]);
}

#[test]
fn a_picture_that_is_best_sent_whole_has_no_copy() {
    let whole = photo(700, 500, |_| {});
    assert!(smaller(&whole, wide(600)).is_none(), "hardly smaller");
    assert!(smaller(&whole, wide(1400)).is_none(), "never larger");
    assert!(smaller(&whole[..whole.len() / 8], wide(100)).is_none(), "cut short");
    assert!(smaller(b"GIF89a and the rest", wide(100)).is_none());
    assert!(smaller(b"", wide(100)).is_none());
    let pixels = drawn(800, 600, 4);
    let moves = drawing(800, 600, &pixels, |i| {
        i.animation_control = Some(png::AnimationControl { num_frames: 1, num_plays: 0 });
        i.frame_control = Some(png::FrameControl { width: 800, height: 600, ..Default::default() });
    });
    assert!(smaller(&moves, wide(100)).is_none(), "one that moves");
    let grey = {
        let mut out = Vec::new();
        let ink = vec![90; 800 * 600 * 4];
        jpeg_encoder::Encoder::new(&mut out, 90).encode(&ink, 800, 600, jpeg_encoder::ColorType::Cmyk).unwrap();
        out
    };
    assert!(smaller(&grey, wide(100)).is_none(), "inks for print");
}

#[test]
fn a_copy_that_takes_too_much_memory_to_make_is_not_made() {
    // 24 million pixels. Shown at up to half its width, a quarter of them are read.
    let whole = photo(6000, 4000, |_| {});
    assert!(smaller(&whole, wide(2900)).is_some());
    assert!(smaller(&whole, wide(3200)).is_none(), "all of it is read");
    // A progressive one is held whole however small it is shown.
    assert!(smaller(&photo(6000, 4000, |e| e.set_progressive(true)), wide(400)).is_none(), "progressive");
    assert!(smaller(&photo(3264, 2448, |e| e.set_progressive(true)), wide(1400)).is_some());
    // A drawing is read a row at a time, so what counts is the copy.
    let long = drawing(3000, 8000, &vec![120; 3000 * 8000], |i| i.color_type = png::ColorType::Grayscale);
    assert!(smaller(&long, wide(1000)).is_some());
    assert!(smaller(&long, wide(2300)).is_none(), "the copy is too large");
}
