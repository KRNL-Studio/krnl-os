//! The terminal emulator kept beside each session, so a viewer that joins late, or falls behind,
//! is shown the screen as it is now instead of a replay from the first byte.

/// Rows of scrollback the emulator keeps. At 120 columns this is a few MB a session.
const SCROLLBACK_ROWS: usize = 1000;

/// The most a snapshot may be: a screen frame's payload less its kind, stream and offset.
const MOST: usize = crate::protocol::MAX_FRAME - 13;

/// Switches a reset terminal to its alternate screen.
const ALTERNATE: &str = "\x1b[?1049h";

/// The visible screen as plain text and the cursor, in at most `room` bytes. A cell can hold a
/// base character and many combining marks, so a full screen of them can be several MB even as
/// plain text. Marks are dropped first, then trailing text, so the frame is never refused.
fn plain(screen: &vt100::Screen, room: usize) -> String {
    let (row, col) = screen.cursor_position();
    let cursor = format!("\x1b[{};{}H", row + 1, col + 1);
    let room = room.saturating_sub(cursor.len());
    let mut text = screen.contents().replace('\n', "\r\n");
    if text.len() > room {
        let (rows, cols) = (screen.size().0.get(), screen.size().1.get());
        let lines: Vec<String> = (0..rows)
            .map(|r| {
                let line: String = (0..cols)
                    .map(|c| screen.cell(r, c).and_then(|cell| cell.contents().chars().next()).unwrap_or(' '))
                    .collect();
                line.trim_end().to_string()
            })
            .collect();
        text = lines.join("\r\n").trim_end().to_string();
    }
    if text.len() > room {
        let mut end = room;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text + &cursor
}

pub struct Screen {
    parser: vt100::Parser,
}

/// A size from a viewer, which may say 0.
fn nz(n: u16) -> std::num::NonZeroU16 {
    std::num::NonZeroU16::new(n.max(1)).unwrap()
}

impl Screen {
    pub fn new(rows: u16, cols: u16) -> Self {
        Screen { parser: vt100::Parser::new(nz(rows), nz(cols), SCROLLBACK_ROWS) }
    }

    pub fn process(&mut self, bytes: &[u8]) {
        self.parser.process(bytes);
    }

    pub fn resize(&mut self, rows: u16, cols: u16) {
        self.parser.set_size(nz(rows), nz(cols));
    }

    /// Bytes that turn a freshly reset terminal of the same size into this one: the scrollback
    /// rows first, pushed up off the screen, then the visible screen, cursor and input modes.
    /// The result always fits one screen frame: the oldest scrollback rows are left out when it
    /// would not, and a visible screen too big to send formatted is sent as plain text.
    pub fn snapshot(&mut self) -> Vec<u8> {
        let screen = self.parser.screen_mut();
        let (rows, cols) = (screen.size().0.get(), screen.size().1.get());
        let mut out = String::from("\x1bc");
        let alternate = screen.alternate_screen();
        let fixed = out.len() + if alternate { ALTERNATE.len() } else { 0 };
        let mut state = screen.state_formatted();
        if fixed + state.len() > MOST {
            state = plain(screen, MOST - fixed);
        }
        if alternate {
            out.push_str(ALTERNATE);
        } else {
            let mut back: Vec<String> = Vec::new();
            screen.set_scrollback(usize::MAX);
            let mut left = screen.scrollback();
            while left > 0 {
                screen.set_scrollback(left);
                let take = left.min(rows as usize);
                back.extend(screen.rows_formatted(0, cols).take(take).map(|row| row + "\x1b[0m\r\n"));
                left -= take;
            }
            screen.set_scrollback(0);
            let pad = "\r\n".repeat(rows.saturating_sub(1) as usize);
            let mut room = MOST.saturating_sub(out.len() + state.len() + pad.len());
            let mut keep = 0;
            for row in back.iter().rev() {
                if row.len() > room {
                    break;
                }
                room -= row.len();
                keep += 1;
            }
            if keep > 0 {
                for row in &back[back.len() - keep..] {
                    out.push_str(row);
                }
                out.push_str(&pad);
            }
        }
        out.push_str(&state);
        out.into_bytes()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn lines(s: &Screen) -> Vec<String> {
        s.parser.screen().contents().lines().map(|l| l.trim_end().to_string()).collect()
    }

    #[test]
    fn a_snapshot_redraws_the_same_screen() {
        let mut a = Screen::new(5, 20);
        a.process(b"\x1b[1;31mred\x1b[0m plain\r\nsecond line\r\n\x1b[3;5Hplaced");
        let mut b = Screen::new(5, 20);
        b.process(&a.snapshot());
        assert_eq!(b.parser.screen().contents_formatted(), a.parser.screen().contents_formatted());
        assert_eq!(b.parser.screen().cursor_position(), a.parser.screen().cursor_position());
    }

    #[test]
    fn a_snapshot_carries_the_scrollback_in_order() {
        let mut a = Screen::new(3, 20);
        for i in 0..10 {
            a.process(format!("line {i}\r\n").as_bytes());
        }
        let mut b = Screen::new(3, 20);
        b.process(&a.snapshot());
        assert_eq!(lines(&b), lines(&a));
        let screen = b.parser.screen_mut();
        screen.set_scrollback(usize::MAX);
        let kept = screen.scrollback();
        assert!(kept >= 8, "only {kept} rows of scrollback came across");
        let top: Vec<String> = screen.rows(0, 20).map(|r| r.trim_end().to_string()).collect();
        assert_eq!(top[0], "line 0");
    }

    #[test]
    fn a_snapshot_of_the_alternate_screen_stays_on_it() {
        let mut a = Screen::new(4, 10);
        a.process(b"main\x1b[?1049h\x1b[Hfull");
        let mut b = Screen::new(4, 10);
        b.process(&a.snapshot());
        assert!(b.parser.screen().alternate_screen());
        assert_eq!(lines(&b), lines(&a));
    }

    #[test]
    fn a_snapshot_of_a_wide_coloured_scrollback_fits_one_frame_and_keeps_the_newest_rows() {
        let mut a = Screen::new(60, 400);
        for line in 0..1500 {
            let cells: String = (0..400).map(|i| format!("\x1b[38;5;{}m{}", (line + i) % 256, i % 10)).collect();
            a.process(format!("{cells}\x1b[0m\r\nline {line}\r\n").as_bytes());
        }
        let shot = a.snapshot();
        assert!(shot.len() <= MOST, "{} bytes", shot.len());
        let mut b = Screen::new(60, 400);
        b.process(&shot);
        assert_eq!(lines(&b), lines(&a), "the visible screen is the same");
        a.parser.screen_mut().set_scrollback(60);
        b.parser.screen_mut().set_scrollback(60);
        assert_eq!(lines(&b), lines(&a), "a page of the newest scrollback is kept");
        b.parser.screen_mut().set_scrollback(usize::MAX);
        a.parser.screen_mut().set_scrollback(usize::MAX);
        assert!(b.parser.screen().scrollback() < a.parser.screen().scrollback(), "the oldest rows were left out");
    }

    #[test]
    fn a_screen_full_of_combining_marks_still_fits_one_frame() {
        let mut a = Screen::new(200, 500);
        let cell = format!("a{}", "\u{301}".repeat(9));
        a.process(cell.repeat(99_999).as_bytes());
        let shot = a.snapshot();
        assert!(shot.len() <= MOST, "{} bytes", shot.len());
        let mut b = Screen::new(200, 500);
        b.process(&shot);
        let first = b.parser.screen().cell(0, 0).map(|c| c.contents().chars().next());
        assert_eq!(first, Some(Some('a')), "the screen's text is still there");
        assert_eq!(b.parser.screen().cursor_position(), a.parser.screen().cursor_position());
    }

    #[test]
    fn an_alternate_screen_full_of_combining_marks_still_fits_one_frame() {
        let mut a = Screen::new(200, 500);
        let cell = format!("a{}", "\u{301}".repeat(9));
        a.process(format!("\x1b[?1049h{}", cell.repeat(100_000)).as_bytes());
        let shot = a.snapshot();
        assert!(shot.len() <= MOST, "{} bytes", shot.len());
        let mut b = Screen::new(200, 500);
        b.process(&shot);
        assert!(b.parser.screen().alternate_screen());
    }
}
