pub mod debugger;
pub mod dependencies;
pub mod env;
pub mod reaper;
pub mod runner;
pub mod terminal;

use tokio::io::{AsyncRead, AsyncReadExt};

/// Reads an async stream into memory up to `limit_bytes` and continues draining
/// any remaining bytes until EOF or read error so a child process cannot
/// deadlock on a full stdout/stderr pipe.
pub(crate) async fn read_capped_stream<R: AsyncRead + Unpin>(
    mut reader: R,
    limit_bytes: usize,
) -> (Vec<u8>, bool) {
    let mut kept = Vec::new();
    let mut buffer = [0_u8; 8192];
    let mut truncated = false;
    loop {
        match reader.read(&mut buffer).await {
            Ok(0) | Err(_) => break,
            Ok(count) => {
                let remaining = limit_bytes.saturating_sub(kept.len());
                kept.extend_from_slice(&buffer[..count.min(remaining)]);
                truncated |= count > remaining;
            }
        }
    }
    (kept, truncated)
}

/// RAII guard that aborts a spawned task if the owning future is dropped
/// before the task completes or is explicitly disarmed.
struct AbortOnDrop<T>(Option<tokio::task::JoinHandle<T>>);

impl<T> AbortOnDrop<T> {
    fn new(handle: tokio::task::JoinHandle<T>) -> Self {
        Self(Some(handle))
    }

    fn handle_mut(&mut self) -> &mut tokio::task::JoinHandle<T> {
        self.0
            .as_mut()
            .expect("join handle still present while armed")
    }

    fn disarm(&mut self) -> Option<tokio::task::JoinHandle<T>> {
        self.0.take()
    }
}

impl<T> Drop for AbortOnDrop<T> {
    fn drop(&mut self) {
        if let Some(handle) = self.0.take() {
            handle.abort();
        }
    }
}

/// Waits up to `drain_timeout` for a capped-stream reader task to finish.
/// If a descendant still holds the pipe open past the deadline, aborts the
/// task and flags the output as truncated. If the returned future is dropped
/// before completion (including before its first poll), the task is aborted
/// automatically via `AbortOnDrop`.
pub(crate) fn join_capped_output(
    task: Option<tokio::task::JoinHandle<(Vec<u8>, bool)>>,
    drain_timeout: std::time::Duration,
) -> impl std::future::Future<Output = (Vec<u8>, bool)> {
    let task_guard = task.map(AbortOnDrop::new);
    async move {
        let Some(mut task_guard) = task_guard else {
            return (Vec::new(), false);
        };
        match tokio::time::timeout(drain_timeout, task_guard.handle_mut()).await {
            Ok(Ok(output)) => {
                task_guard.disarm();
                output
            }
            Ok(Err(_)) => {
                task_guard.disarm();
                (Vec::new(), false)
            }
            Err(_) => {
                if let Some(task) = task_guard.disarm() {
                    task.abort();
                }
                (Vec::new(), true)
            }
        }
    }
}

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
mod join_capped_output_tests {
    use std::{
        pin::Pin,
        task::{Context, Poll},
        time::Duration,
    };

    use tokio::{
        io::{AsyncRead, AsyncWriteExt, ReadBuf},
        sync::oneshot,
    };

    use super::{join_capped_output, read_capped_stream};

    struct DropProbeReader<R> {
        inner: R,
        _dropped: oneshot::Sender<()>,
    }

    impl<R: AsyncRead + Unpin> AsyncRead for DropProbeReader<R> {
        fn poll_read(
            mut self: Pin<&mut Self>,
            cx: &mut Context<'_>,
            buf: &mut ReadBuf<'_>,
        ) -> Poll<std::io::Result<()>> {
            Pin::new(&mut self.inner).poll_read(cx, buf)
        }
    }

    #[tokio::test]
    async fn join_capped_output_preserves_none_normal_and_truncated_behavior() {
        assert_eq!(
            join_capped_output(None, Duration::from_millis(50)).await,
            (Vec::new(), false)
        );

        let (mut writer, reader) = tokio::io::duplex(64);
        let task = tokio::spawn(read_capped_stream(reader, 16));
        writer.write_all(b"hello world").await.unwrap();
        drop(writer);
        let (bytes, truncated) = join_capped_output(Some(task), Duration::from_secs(1)).await;
        assert_eq!(bytes, b"hello world");
        assert!(!truncated);

        let (mut writer, reader) = tokio::io::duplex(64);
        let task = tokio::spawn(read_capped_stream(reader, 5));
        writer.write_all(b"hello world").await.unwrap();
        drop(writer);
        let (bytes, truncated) = join_capped_output(Some(task), Duration::from_secs(1)).await;
        assert_eq!(bytes, b"hello");
        assert!(truncated);
    }

    #[tokio::test]
    async fn join_capped_output_aborts_reader_and_marks_truncated_on_timeout() {
        let (_writer, reader) = tokio::io::duplex(64);
        let (drop_tx, drop_rx) = oneshot::channel();
        let probe_reader = DropProbeReader {
            inner: reader,
            _dropped: drop_tx,
        };
        let task = tokio::spawn(read_capped_stream(probe_reader, 1024));

        let (bytes, truncated) = join_capped_output(Some(task), Duration::from_millis(50)).await;
        assert!(bytes.is_empty());
        assert!(truncated);

        tokio::time::timeout(Duration::from_secs(1), drop_rx)
            .await
            .expect("reader task should be aborted and dropped on timeout")
            .unwrap_err();
    }

    #[tokio::test]
    async fn join_capped_output_aborts_reader_when_future_is_dropped_while_draining() {
        let (_writer, reader) = tokio::io::duplex(64);
        let (drop_tx, drop_rx) = oneshot::channel();
        let probe_reader = DropProbeReader {
            inner: reader,
            _dropped: drop_tx,
        };
        let task = tokio::spawn(read_capped_stream(probe_reader, 1024));

        let outer = tokio::spawn(join_capped_output(Some(task), Duration::from_secs(30)));
        tokio::time::sleep(Duration::from_millis(30)).await;
        outer.abort();
        let _ = outer.await;

        tokio::time::timeout(Duration::from_secs(1), drop_rx)
            .await
            .expect("reader task should be aborted when join_capped_output future is dropped")
            .unwrap_err();
    }

    #[tokio::test]
    async fn join_capped_output_aborts_reader_when_unpolled_future_is_dropped() {
        let (_writer, reader) = tokio::io::duplex(64);
        let (drop_tx, drop_rx) = oneshot::channel();
        let probe_reader = DropProbeReader {
            inner: reader,
            _dropped: drop_tx,
        };
        let task = tokio::spawn(read_capped_stream(probe_reader, 1024));

        let drain_future = join_capped_output(Some(task), Duration::from_secs(30));
        drop(drain_future);

        tokio::time::timeout(Duration::from_secs(1), drop_rx)
            .await
            .expect("reader task should be aborted even if join_capped_output is never polled")
            .unwrap_err();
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
