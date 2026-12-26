//! Byte-oriented framing for bounded provider Server-Sent Events.

use std::{io, time::Duration};

const MAX_SSE_FRAME_BYTES: usize = 2 * 1024 * 1024;
const MAX_RETAINED_LINE_CAPACITY: usize = 64 * 1024;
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
        while !bytes.is_empty() {
            if self.skip_lf {
                self.skip_lf = false;
                if bytes[0] == b'\n' {
                    *bytes = &bytes[1..];
                    // Account for CRLF on a nonblank line as two wire bytes.
                    if self.frame_bytes != 0 {
                        self.count_byte()?;
                    }
                    continue;
                }
            }
            match bytes.iter().position(|&b| b == b'\r' || b == b'\n') {
                Some(idx) => {
                    let segment = &bytes[..idx];
                    let delim = bytes[idx];
                    *bytes = &bytes[idx + 1..];
                    self.skip_lf = delim == b'\r';
                    let line_has_bytes = !self.line.is_empty() || idx > 0;
                    if line_has_bytes {
                        self.count_bytes(idx + 1)?;
                    }
                    let event = if self.line.is_empty() {
                        self.finish_line_slice(segment)?
                    } else {
                        if idx > 0 {
                            self.line.extend_from_slice(segment);
                        }
                        self.finish_line()?
                    };
                    if let Some(event) = event {
                        return Ok(Some(event));
                    }
                }
                None => {
                    self.count_bytes(bytes.len())?;
                    self.line.extend_from_slice(bytes);
                    *bytes = &[];
                }
            }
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
        self.count_bytes(1)
    }

    fn count_bytes(&mut self, len: usize) -> io::Result<()> {
        if len > MAX_SSE_FRAME_BYTES.saturating_sub(self.frame_bytes) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidData,
                "SSE frame exceeded its byte limit",
            ));
        }
        self.frame_bytes += len;
        Ok(())
    }

    fn reset_line(&mut self) {
        self.line.clear();
        if self.line.capacity() > MAX_RETAINED_LINE_CAPACITY {
            self.line.shrink_to(MAX_RETAINED_LINE_CAPACITY);
        }
    }

    fn finish_line(&mut self) -> io::Result<Option<SseEvent>> {
        let result = Self::parse_line(
            &self.line,
            &mut self.started,
            &mut self.frame_bytes,
            &mut self.event,
            &mut self.data,
        );
        self.reset_line();
        result
    }

    fn finish_line_slice(&mut self, raw: &[u8]) -> io::Result<Option<SseEvent>> {
        Self::parse_line(
            raw,
            &mut self.started,
            &mut self.frame_bytes,
            &mut self.event,
            &mut self.data,
        )
    }

    fn parse_line(
        raw: &[u8],
        started: &mut bool,
        frame_bytes: &mut usize,
        event: &mut String,
        data: &mut String,
    ) -> io::Result<Option<SseEvent>> {
        let line = std::str::from_utf8(raw)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error))?;
        let line = if std::mem::replace(started, true) {
            line
        } else {
            line.strip_prefix('\u{feff}').unwrap_or(line)
        };
        if line.is_empty() {
            *frame_bytes = 0;
            return Ok(Self::dispatch_fields(event, data));
        }
        let (field, value) = line.split_once(':').unwrap_or((line, ""));
        let value = value.strip_prefix(' ').unwrap_or(value);
        match field {
            "event" => {
                event.clear();
                event.push_str(value);
            }
            "data" => {
                data.push_str(value);
                data.push('\n');
            }
            _ => {}
        }
        Ok(None)
    }

    fn dispatch(&mut self) -> Option<SseEvent> {
        Self::dispatch_fields(&mut self.event, &mut self.data)
    }

    fn dispatch_fields(event: &mut String, data: &mut String) -> Option<SseEvent> {
        let event = std::mem::take(event);
        data.pop()?;
        Some(SseEvent {
            event: if event.is_empty() {
                "message".to_owned()
            } else {
                event
            },
            data: std::mem::take(data),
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

    #[test]
    fn large_line_releases_excess_buffer_capacity() {
        let large_payload = "a".repeat(1_536 * 1024);
        let mut wire = Vec::with_capacity(large_payload.len() + 64);
        wire.extend_from_slice(b"data: ");
        wire.extend_from_slice(large_payload.as_bytes());
        wire.extend_from_slice(b"\n\ndata: small\n\n");

        let mut frames = SseFrames::default();
        let mut events = Vec::new();
        let mut saw_expanded = false;
        for mut chunk in wire.chunks(8 * 1024) {
            while let Some(event) = frames.next(&mut chunk).unwrap() {
                events.push(event);
            }
            if frames.line.capacity() > MAX_RETAINED_LINE_CAPACITY {
                saw_expanded = true;
            }
        }
        assert!(frames.finish().unwrap().is_none());
        assert!(saw_expanded);
        assert_eq!(events.len(), 2);
        assert_eq!(events[0].data.len(), large_payload.len());
        assert_eq!(events[1].data, "small");
        assert!(
            frames.line.capacity() <= MAX_RETAINED_LINE_CAPACITY,
            "expected retained line capacity <= {}, got {}",
            MAX_RETAINED_LINE_CAPACITY,
            frames.line.capacity()
        );
    }

    #[test]
    fn split_crlf_counts_both_bytes_against_frame_limit() {
        let prefix = b"data: ";
        let payload_len = MAX_SSE_FRAME_BYTES - prefix.len() - 1;
        let mut first_chunk = Vec::with_capacity(MAX_SSE_FRAME_BYTES);
        first_chunk.extend_from_slice(prefix);
        first_chunk.resize(prefix.len() + payload_len, b'x');
        first_chunk.push(b'\r');

        let mut frames = SseFrames::default();
        let mut slice = first_chunk.as_slice();
        assert!(frames.next(&mut slice).unwrap().is_none());
        assert_eq!(frames.frame_bytes, MAX_SSE_FRAME_BYTES);

        let mut lf_chunk = b"\n".as_slice();
        let error = frames.next(&mut lf_chunk).err().unwrap();
        assert_eq!(error.kind(), io::ErrorKind::InvalidData);
    }
}
