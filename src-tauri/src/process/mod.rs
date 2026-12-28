pub mod debugger;
pub mod dependencies;
pub mod env;
pub mod reaper;
pub mod runner;
pub mod terminal;

/// A pipe read can end between bytes of a UTF-8 scalar. Keep only that partial
/// scalar across reads; complete but invalid byte sequences are rendered as �.
#[derive(Default)]
struct OutputUtf8 {
    tail: Vec<u8>,
}

impl OutputUtf8 {
    fn append(&mut self, bytes: &[u8], output: &mut String) {
        let mut joined = Vec::new();
        let mut bytes = if self.tail.is_empty() {
            bytes
        } else {
            std::mem::swap(&mut joined, &mut self.tail);
            joined.extend_from_slice(bytes);
            joined.as_slice()
        };
        while !bytes.is_empty() {
            match std::str::from_utf8(bytes) {
                Ok(text) => {
                    output.push_str(text);
                    return;
                }
                Err(error) => {
                    let (prefix, remainder) = bytes.split_at(error.valid_up_to());
                    // valid_up_to establishes that this prefix is UTF-8.
                    output.push_str(&String::from_utf8_lossy(prefix));
                    let Some(invalid_length) = error.error_len() else {
                        self.tail.extend_from_slice(remainder);
                        return;
                    };
                    output.push('\u{fffd}');
                    bytes = &remainder[invalid_length..];
                }
            }
        }
    }

    fn finish(&mut self, output: &mut String) {
        output.push_str(&String::from_utf8_lossy(&self.tail));
        self.tail.clear();
    }
}

#[cfg(test)]
mod output_utf8_tests {
    use super::OutputUtf8;

    #[test]
    fn output_keeps_multibyte_characters_intact_at_every_read_boundary() {
        let input = "A中文🌍\u{1b}[0m";
        for size in 1..=input.len() {
            let mut decoder = OutputUtf8::default();
            let mut output = String::new();
            for bytes in input.as_bytes().chunks(size) {
                decoder.append(bytes, &mut output);
            }
            decoder.finish(&mut output);
            assert_eq!(output, input);
        }
    }

    #[test]
    fn output_reports_complete_invalid_bytes_and_an_incomplete_eof() {
        let mut decoder = OutputUtf8::default();
        let mut output = String::new();
        decoder.append(b"hi\xff\xe4", &mut output);
        assert_eq!(output, "hi�");
        decoder.finish(&mut output);
        assert_eq!(output, "hi��");
    }
}
