//! A session's output on disk: every byte its terminal printed, addressed by the byte's offset
//! from the session's first byte. Kept in pieces so the oldest output can be dropped whole when a
//! session passes its cap. Offsets never change when pieces go, so a viewer's offset stays valid
//! or is plainly older than `start`.

use std::collections::VecDeque;
use std::fs::{self, File, OpenOptions};
use std::io::{self, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

#[derive(Debug, Clone, Copy)]
pub struct Limits {
    pub piece: u64,
    pub total: u64,
}

impl Default for Limits {
    fn default() -> Self {
        Limits { piece: 4 << 20, total: 64 << 20 }
    }
}

#[derive(Debug, Clone, Copy)]
struct Piece {
    start: u64,
    len: u64,
}

pub struct OutputLog {
    dir: PathBuf,
    limits: Limits,
    pieces: VecDeque<Piece>,
    /// The last piece, open for appending. None until the first append after `open`.
    file: Option<File>,
    end: u64,
    /// `end`, kept on disk for when the disk refuses output at the very end, since the pieces
    /// then fall short of it. Made with the log, so writing it later needs no new room.
    end_file: Option<File>,
}

/// The file `end_file` is kept in, beside the pieces.
const END: &str = "end";

fn piece_path(dir: &Path, start: u64) -> PathBuf {
    dir.join(format!("{start:020}.out"))
}

impl OutputLog {
    pub fn create(dir: &Path, limits: Limits) -> io::Result<Self> {
        fs::create_dir_all(dir)?;
        let mut end_file = OpenOptions::new().create(true).truncate(true).write(true).open(dir.join(END))?;
        end_file.write_all(&0u64.to_le_bytes())?;
        let pieces = VecDeque::new();
        Ok(OutputLog { dir: dir.to_path_buf(), limits, pieces, file: None, end: 0, end_file: Some(end_file) })
    }

    /// The log a session left on disk, as far as its pieces go.
    pub fn open(dir: &Path, limits: Limits) -> io::Result<Self> {
        let mut pieces: Vec<Piece> = Vec::new();
        if dir.is_dir() {
            for entry in fs::read_dir(dir)? {
                let entry = entry?;
                if !entry.file_type()?.is_file() {
                    continue;
                }
                let name = entry.file_name();
                let Some(start) = name.to_str().and_then(|n| n.strip_suffix(".out")).and_then(|n| n.parse().ok())
                else {
                    continue;
                };
                pieces.push(Piece { start, len: entry.metadata()?.len() });
            }
        }
        pieces.sort_by_key(|p| p.start);
        let kept = pieces.last().map_or(0, |p| p.start + p.len);
        let saved = fs::read(dir.join(END)).ok().and_then(|b| b.try_into().ok()).map_or(0, u64::from_le_bytes);
        let end_file = OpenOptions::new().write(true).open(dir.join(END)).ok();
        Ok(OutputLog {
            dir: dir.to_path_buf(),
            limits,
            pieces: pieces.into(),
            file: None,
            end: kept.max(saved),
            end_file,
        })
    }

    /// The oldest offset still kept.
    pub fn start(&self) -> u64 {
        self.pieces.front().map_or(self.end, |p| p.start)
    }

    /// The offset after the last byte.
    pub fn end(&self) -> u64 {
        self.end
    }

    /// Where kept output resumes after a gap at `at`: the start of the next piece.
    pub fn next_kept(&self, at: u64) -> Option<u64> {
        self.pieces.iter().map(|p| p.start).find(|&start| start > at)
    }

    /// Appends `data` and returns the offset of its first byte. Offsets advance even when the
    /// disk refuses the bytes: what did not reach the disk is a gap, which `read` refuses, so a
    /// viewer is shown a screen there instead of bytes at the wrong offset.
    pub fn append(&mut self, data: &[u8]) -> u64 {
        let first = self.end;
        if let Err(e) = self.write(data) {
            tracing::warn!(dir = %self.dir.display(), "output not kept on disk: {e}");
            if let Some(last) = self.pieces.back_mut() {
                if let Ok(meta) = fs::metadata(piece_path(&self.dir, last.start)) {
                    last.len = meta.len().min(last.len);
                }
            }
            self.file = None;
            self.end = first + data.len() as u64;
            self.save_end();
        }
        if let Err(e) = self.trim() {
            tracing::warn!(dir = %self.dir.display(), "could not drop old output: {e}");
        }
        first
    }

    fn write(&mut self, mut data: &[u8]) -> io::Result<()> {
        while !data.is_empty() {
            let fresh = self.pieces.back().is_none_or(|p| p.len >= self.limits.piece || p.start + p.len != self.end);
            if fresh {
                self.pieces.push_back(Piece { start: self.end, len: 0 });
                self.file = None;
            }
            if self.file.is_none() {
                let start = self.pieces.back().unwrap().start;
                self.file = Some(OpenOptions::new().create(true).append(true).open(piece_path(&self.dir, start))?);
            }
            let last = self.pieces.back_mut().unwrap();
            let n = (self.limits.piece - last.len).min(data.len() as u64) as usize;
            self.file.as_mut().unwrap().write_all(&data[..n])?;
            last.len += n as u64;
            self.end += n as u64;
            data = &data[n..];
        }
        Ok(())
    }

    /// Writes `end` over the saved one, in place, so a krnld that stops now still knows where
    /// the output ended when its last bytes never reached the disk.
    fn save_end(&mut self) {
        let Some(f) = self.end_file.as_mut() else { return };
        if let Err(e) = f.seek(SeekFrom::Start(0)).and_then(|_| f.write_all(&self.end.to_le_bytes())) {
            tracing::warn!(dir = %self.dir.display(), "could not save where the output ends: {e}");
        }
    }

    fn trim(&mut self) -> io::Result<()> {
        let mut total: u64 = self.pieces.iter().map(|p| p.len).sum();
        while total > self.limits.total && self.pieces.len() > 1 {
            let oldest = self.pieces.pop_front().unwrap();
            fs::remove_file(piece_path(&self.dir, oldest.start))?;
            total -= oldest.len;
        }
        Ok(())
    }

    /// Up to `max` bytes from `from`. Refused when `from` is older than `start`, past `end`, or
    /// in a gap the disk did not keep.
    pub fn read(&self, from: u64, max: usize) -> io::Result<Vec<u8>> {
        let not_kept = || io::Error::new(io::ErrorKind::NotFound, format!("output at {from} is not kept"));
        if from < self.start() || from > self.end {
            return Err(not_kept());
        }
        let mut out = Vec::new();
        let mut at = from;
        for piece in &self.pieces {
            if piece.start + piece.len <= at {
                continue;
            }
            if piece.start > at || out.len() >= max {
                break;
            }
            let mut f = File::open(piece_path(&self.dir, piece.start))?;
            f.seek(SeekFrom::Start(at - piece.start))?;
            let want = ((piece.start + piece.len - at) as usize).min(max - out.len());
            let before = out.len();
            f.take(want as u64).read_to_end(&mut out)?;
            let got = out.len() - before;
            at += got as u64;
            if got < want {
                break;
            }
        }
        if out.is_empty() && at < self.end {
            return Err(not_kept());
        }
        Ok(out)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    struct Dir(PathBuf);
    impl Drop for Dir {
        fn drop(&mut self) {
            fs::remove_dir_all(&self.0).ok();
        }
    }
    fn dir() -> Dir {
        Dir(std::env::temp_dir().join(format!("krnld-output-{}-{:x}", std::process::id(), rand::random::<u64>())))
    }

    #[test]
    fn offsets_count_every_byte_across_pieces() {
        let d = dir();
        let mut log = OutputLog::create(&d.0, Limits { piece: 4, total: 1000 }).unwrap();
        assert_eq!(log.append(b"hello"), 0);
        assert_eq!(log.append(b" world"), 5);
        assert_eq!(log.end(), 11);
        assert_eq!(log.read(0, 100).unwrap(), b"hello world");
        assert_eq!(log.read(3, 5).unwrap(), b"lo wo");
        assert_eq!(log.read(11, 5).unwrap(), b"");
    }

    #[test]
    fn the_oldest_pieces_go_past_the_cap_and_offsets_stay_put() {
        let d = dir();
        let mut log = OutputLog::create(&d.0, Limits { piece: 4, total: 8 }).unwrap();
        log.append(b"aaaabbbbccccdd");
        assert_eq!(log.start(), 8);
        assert_eq!(log.end(), 14);
        assert_eq!(log.read(8, 100).unwrap(), b"ccccdd");
        assert_eq!(log.read(2, 1).unwrap_err().kind(), io::ErrorKind::NotFound);
    }

    #[test]
    fn a_log_reopened_from_disk_keeps_its_offsets() {
        let d = dir();
        let mut log = OutputLog::create(&d.0, Limits { piece: 4, total: 8 }).unwrap();
        log.append(b"aaaabbbbccccdd");
        drop(log);
        let mut log = OutputLog::open(&d.0, Limits { piece: 4, total: 8 }).unwrap();
        assert_eq!((log.start(), log.end()), (8, 14));
        assert_eq!(log.append(b"ee"), 14);
        assert_eq!(log.read(12, 100).unwrap(), b"ddee");
    }

    #[test]
    fn a_gap_at_the_end_survives_reopening() {
        let d = dir();
        let mut log = OutputLog::create(&d.0, Limits { piece: 4, total: 64 }).unwrap();
        log.append(b"kept");
        // The next piece cannot be made: a folder has its name.
        fs::create_dir(piece_path(&d.0, 4)).unwrap();
        assert_eq!(log.append(b"lost!!"), 4);
        drop(log);
        let mut back = OutputLog::open(&d.0, Limits { piece: 4, total: 64 }).unwrap();
        fs::remove_dir(piece_path(&d.0, 4)).unwrap();
        assert_eq!((back.start(), back.end()), (0, 10));
        assert_eq!(back.read(0, 100).unwrap(), b"kept");
        assert!(back.read(4, 100).is_err(), "the refused bytes are a gap");
        assert_eq!(back.append(b"more"), 10, "offsets go on from the saved end");
        assert_eq!(back.read(10, 100).unwrap(), b"more");
        assert_eq!(back.next_kept(4), Some(10));
    }

    #[test]
    fn bytes_the_disk_refused_are_a_gap_and_offsets_go_on() {
        let d = dir();
        let mut log = OutputLog::create(&d.0, Limits { piece: 4, total: 1000 }).unwrap();
        log.append(b"aaaa");
        fs::remove_dir_all(&d.0).unwrap();
        assert_eq!(log.append(b"lost"), 4);
        fs::create_dir_all(&d.0).unwrap();
        assert_eq!(log.append(b"kept"), 8);
        assert_eq!(log.end(), 12);
        assert_eq!(log.read(8, 100).unwrap(), b"kept");
        assert_eq!(log.read(5, 100).unwrap_err().kind(), io::ErrorKind::NotFound);
    }
}
