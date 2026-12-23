//! A hybrid logical clock. Every change a device makes is stamped with one, so changes from devices
//! that were offline at the same time still have one order that every device agrees on: wall time
//! first, then a counter for changes in the same millisecond, then the device that made it.

use std::fmt;

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash)]
pub struct Hlc {
    pub millis: u64,
    pub counter: u32,
    pub device: u64,
}

impl Hlc {
    /// Fixed width, so stamps sort as text the same way they sort as values.
    pub fn encode(&self) -> String {
        format!("{:013}-{:06}-{:016x}", self.millis, self.counter, self.device)
    }

    /// Read a stamp back. Other spellings of the same stamp (`1-2-3`, a leading `+`) are read as
    /// it, so compare `encode()` of the result, not the text given. A millisecond or counter wider
    /// than the fixed width is refused, because its text would sort out of order.
    pub fn decode(s: &str) -> Option<Hlc> {
        let mut parts = s.split('-');
        let millis = parts.next()?.parse().ok().filter(|m| *m <= MAX_MILLIS)?;
        let counter = parts.next()?.parse().ok().filter(|c| *c <= MAX_COUNTER)?;
        let device = u64::from_str_radix(parts.next()?, 16).ok()?;
        parts.next().is_none().then_some(Hlc { millis, counter, device })
    }
}

impl fmt::Display for Hlc {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(&self.encode())
    }
}

/// The largest counter the six-digit text form holds.
const MAX_COUNTER: u32 = 999_999;

/// The largest millisecond the thirteen-digit text form holds (in the year 2286).
pub const MAX_MILLIS: u64 = 9_999_999_999_999;

/// One device's clock. `now` never goes backwards, even when the system clock does.
#[derive(Debug)]
pub struct Clock {
    last: Hlc,
}

impl Clock {
    pub fn new(device: u64) -> Self {
        Clock { last: Hlc { millis: 0, counter: 0, device } }
    }

    pub fn now(&mut self) -> Hlc {
        self.tick(wall_millis())
    }

    fn tick(&mut self, wall: u64) -> Hlc {
        self.last = if wall > self.last.millis {
            Hlc { millis: wall, counter: 0, device: self.last.device }
        } else if self.last.counter < MAX_COUNTER {
            Hlc { counter: self.last.counter + 1, ..self.last }
        } else {
            // The counter is six digits in the text form, so past that the stamp moves to the next
            // millisecond rather than sort out of order.
            Hlc { millis: self.last.millis + 1, counter: 0, ..self.last }
        };
        self.last
    }

    /// Take in a stamp from another device, so this device's next change sorts after it.
    pub fn observe(&mut self, remote: Hlc) {
        if (remote.millis, remote.counter) > (self.last.millis, self.last.counter) {
            self.last = Hlc { millis: remote.millis, counter: remote.counter, device: self.last.device };
        }
    }
}

fn wall_millis() -> u64 {
    std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_full_counter_moves_to_the_next_millisecond_and_still_sorts_as_text() {
        let mut c = Clock::new(7);
        c.observe(Hlc { millis: 5000, counter: MAX_COUNTER, device: 1 });
        let next = c.tick(4000);
        assert_eq!((next.millis, next.counter), (5001, 0));
        assert!(Hlc { millis: 5000, counter: MAX_COUNTER, device: 7 }.encode() < next.encode());
    }

    #[test]
    fn never_goes_backwards() {
        let mut c = Clock::new(7);
        let a = c.tick(1000);
        let b = c.tick(900);
        let d = c.tick(1000);
        assert!(a < b && b < d);
    }

    #[test]
    fn sorts_after_what_it_has_seen() {
        let mut mine = Clock::new(1);
        mine.tick(1000);
        mine.observe(Hlc { millis: 5000, counter: 3, device: 2 });
        let next = mine.tick(1001);
        assert!(next > Hlc { millis: 5000, counter: 3, device: 2 });
    }

    #[test]
    fn text_sorts_like_values() {
        let a = Hlc { millis: 999, counter: 12, device: 9 };
        let b = Hlc { millis: 1000, counter: 1, device: 1 };
        assert!(a.encode() < b.encode());
        assert_eq!(Hlc::decode(&a.encode()), Some(a));
    }

    #[test]
    fn refuses_a_stamp_too_wide_to_sort_as_text() {
        let widest = Hlc { millis: MAX_MILLIS, counter: MAX_COUNTER, device: 1 };
        assert_eq!(Hlc::decode(&widest.encode()), Some(widest));
        assert_eq!(Hlc::decode("0000000001000-1000000-0000000000000001"), None);
        assert_eq!(Hlc::decode("10000000000000-000000-0000000000000001"), None);
    }
}
