use std::fs::File;
use std::io::{self, BufRead, BufReader, Read, Take};
use std::path::Path;

pub const MAX_ARCHIVE_LINE_BYTES: usize = 16 * 1024;
const READ_BUFFER_BYTES: usize = 64 * 1024;

pub struct EventWindow {
    read: BufReader<Take<File>>,
}

impl EventWindow {
    /// Freeze the readable byte range so later appends cannot appear with stale
    /// correction journals. Callers load SC and guard corrections after opening.
    pub fn open(path: &Path, max_bytes: u64) -> io::Result<Self> {
        let file = File::open(path)?;
        let size = file.metadata()?.len();
        if size > max_bytes {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "archive-size-limit",
            ));
        }
        Ok(Self {
            read: BufReader::with_capacity(READ_BUFFER_BYTES, file.take(size)),
        })
    }

    /// Process a bounded JSONL window, including its last line without newline.
    /// Oversize lines consume no additional memory and reach the visitor as None.
    pub fn scan(self, visit: impl FnMut(Option<&[u8]>) -> io::Result<()>) -> io::Result<()> {
        self.scan_cancellable(|| false, visit)
    }

    pub fn scan_cancellable(
        mut self,
        mut cancelled: impl FnMut() -> bool,
        mut visit: impl FnMut(Option<&[u8]>) -> io::Result<()>,
    ) -> io::Result<()> {
        let mut line = Vec::new();
        let mut oversized = false;
        loop {
            if cancelled() {
                return Err(io::Error::new(
                    io::ErrorKind::Interrupted,
                    "archive-scan-cancelled",
                ));
            }
            let buffer = self.read.fill_buf()?;
            if buffer.is_empty() {
                if self.read.get_ref().limit() != 0 {
                    return Err(io::Error::new(
                        io::ErrorKind::UnexpectedEof,
                        "archive-read-short",
                    ));
                }
                if oversized {
                    visit(None)?;
                } else if !line.is_empty() {
                    visit(Some(&line))?;
                }
                return Ok(());
            }
            for piece in buffer.split_inclusive(|byte| *byte == b'\n') {
                let terminated = piece.last() == Some(&b'\n');
                let bytes = if terminated {
                    &piece[..piece.len() - 1]
                } else {
                    piece
                };
                if !oversized {
                    oversized = line.len() + bytes.len() > MAX_ARCHIVE_LINE_BYTES;
                    if !oversized {
                        line.extend_from_slice(bytes);
                    }
                }
                if terminated {
                    if oversized {
                        visit(None)?;
                    } else if !line.is_empty() {
                        visit(Some(&line))?;
                    }
                    line.clear();
                    oversized = false;
                }
            }
            let consumed = buffer.len();
            self.read.consume(consumed);
        }
    }
}
