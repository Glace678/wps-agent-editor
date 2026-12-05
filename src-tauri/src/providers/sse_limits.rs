//! Byte-oriented framing for bounded provider Server-Sent Events.

use std::{io, time::Duration};

const MAX_SSE_FRAME_BYTES: usize = 2 * 1024 * 1024;
pub(crate) const SSE_IDLE_TIMEOUT: Duration = Duration::from_secs(120);
pub(crate) const RESPONSE_HEADERS_TIMEOUT: Duration = Duration::from_secs(30);

pub(crate) struct SseEvent {
    pub(crate) event: String,
    pub(crate) data: String,
}

#[derive(Default)]
pub(crate) struct SseFrames {
    line: Vec<u8>,
    frame_bytes: usize,
    skip_lf: bool,
    started: bool,
    event: String,
    data: String,
}

impl SseFrames {
    /// Return a complete event, leaving the unconsumed part of the chunk for the
    /// next call. CR, LF and CRLF may each cross transport chunk boundaries.
    pub(crate) fn next(&mut self, bytes: &mut &[u8]) -> io::Result<Option<SseEvent>> {
        while let Some((&byte, rest)) = bytes.split_first() {
            *bytes = rest;
            if std::mem::take(&mut self.skip_lf) && byte == b'\n' {
                // Account for CRLF on a nonblank line as two wire bytes.
                if self.frame_bytes != 0 {
                    self.count_byte()?;
                }
                continue;
            }
            if byte == b'\r' || byte == b'\n' {
                self.skip_lf = byte == b'\r';
                if !self.line.is_empty() {
                    self.count_byte()?;
                }
                if let Some(event) = self.finish_line()? {
                    return Ok(Some(event));
                }
                continue;
            }
            self.count_byte()?;
            self.line.push(byte);
        }
        Ok(None)
    }

    /// A clean EOF can finish a provider's final JSON event even when the
    /// provider omitted its blank separator. Transport errors never flush.
    pub(crate) fn finish(&mut self) -> io::Result<Option<SseEvent>> {
        if self.line.is_empty() {
            return Ok(self.dispatch());
        }
        Ok(self.finish_line()?.or_else(|| self.dispatch()))
    }

    fn count_byte(&mut self) -> io::Result<()> {
        if self.frame_bytes == MAX_SSE_FRAME_BYTES {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "SSE frame exceeded its byte limit",
            ));
        }
        self.frame_bytes += 1;
        Ok(())
    }

    fn finish_line(&mut self) -> io::Result<Option<SseEvent>> {
        let line = std::str::from_utf8(&self.line)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let line = if std::mem::replace(&mut self.started, true) {
            line
        } else {
            line.strip_prefix('\u{feff}').unwrap_or(line)
        };
        if line.is_empty() {
            self.line.clear();
            self.frame_bytes = 0;
            return Ok(self.dispatch());
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => {
                self.event.clear();
                self.event.push_str(value);
            }
            "data" => {
                self.data.push_str(value);
                self.data.push('\n');
            }
            _ => {}
        }
        self.line.clear();
        Ok(None)
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        let event = std::mem::take(&mut self.event);
        self.data.pop()?;
        Some(SseEvent {
            event: if event.is_empty() {
                "message".to_owned()
            } else {
                event
            },
            data: std::mem::take(&mut self.data),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn check_frame_restart(mut bytes: &[u8], remaining: usize) {
        let mut frames = SseFrames::default();
        assert_eq!(frames.next(&mut bytes).unwrap().unwrap().data, "hello");
        assert!(frames.next(&mut bytes).unwrap().is_none());
        assert_eq!(frames.frame_bytes, remaining);
    }

    #[test]
    fn blank_lines_reset_the_frame_budget() {
        check_frame_restart(b"data: hello\n\ndata: world\n", b"data: world\n".len());
    }

    #[test]
    fn crlf_blank_lines_are_recognised() {
        check_frame_restart(
            b"data: hello\r\n\r\ndata: world\r\n",
            b"data: world\r\n".len(),
        );
    }

    #[test]
    fn unterminated_oversized_frame_is_rejected() {
        let bytes = vec![b'x'; MAX_SSE_FRAME_BYTES + 1];
        let error = SseFrames::default()
            .next(&mut bytes.as_slice())
            .err()
            .unwrap();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }

    #[test]
    fn multiple_lines_accumulate_until_the_blank_terminator() {
        let input = b"data: x\ndata: y\n";
        let mut frames = SseFrames::default();
        assert!(frames.next(&mut input.as_slice()).unwrap().is_none());
        assert_eq!(frames.frame_bytes, input.len());
        assert_eq!(
            frames.next(&mut b"\n".as_slice()).unwrap().unwrap().data,
            "x\ny"
        );
        assert_eq!(frames.frame_bytes, 0);
    }

    #[test]
    fn preserves_multibyte_crlf_and_multiline_data_at_every_chunk_boundary() {
        let wire = "\u{feff}: hello\r\nevent: content\r\ndata: 中文\r\ndata: 🌍\r\n\r\n";
        for chunk_size in 1..=wire.len() {
            let mut frames = SseFrames::default();
            let mut events = Vec::new();
            for mut chunk in wire.as_bytes().chunks(chunk_size) {
                while let Some(event) = frames.next(&mut chunk).unwrap() {
                    events.push((event.event, event.data));
                }
            }
            assert!(frames.finish().unwrap().is_none());
            assert_eq!(
                events,
                [(String::from("content"), String::from("中文\n🌍"))]
            );
        }
    }

    #[test]
    fn handles_lone_cr_and_flushes_final_data_with_or_without_final_line_ending() {
        for ending in ["", "\r", "\n", "\r\n"] {
            let wire = format!("event: first\rdata: hello\r\rdata: last{ending}");
            let mut bytes = wire.as_bytes();
            let mut frames = SseFrames::default();
            let first = frames.next(&mut bytes).unwrap().unwrap();
            assert_eq!(
                (first.event.as_str(), first.data.as_str()),
                ("first", "hello")
            );
            assert!(frames.next(&mut bytes).unwrap().is_none());
            let last = frames.finish().unwrap().unwrap();
            assert_eq!(
                (last.event.as_str(), last.data.as_str()),
                ("message", "last")
            );
            assert!(frames.finish().unwrap().is_none());
        }
    }
}
