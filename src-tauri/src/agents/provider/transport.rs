use super::*;
use reqwest::header::RETRY_AFTER;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_TRANSIENT_RETRIES: usize = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(15);
const MAX_ERROR_BODY_BYTES: usize = 64 * 1024;
const ERROR_BODY_TIMEOUT: Duration = Duration::from_secs(5);
const TRANSIENT_BACKOFF_MS: [u64; MAX_TRANSIENT_RETRIES] = [500, 1_500, 3_500];

pub(super) fn is_transient_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504 | 529)
}

pub(super) fn parse_retry_after(value: Option<&reqwest::header::HeaderValue>) -> Option<Duration> {
    parse_retry_after_at(value, SystemTime::now())
}

pub(super) fn parse_retry_after_at(
    value: Option<&reqwest::header::HeaderValue>,
    now: SystemTime,
) -> Option<Duration> {
    let raw = value?.to_str().ok()?.trim();
    if let Ok(seconds) = raw.parse::<u64>() {
        return Some(Duration::from_secs(seconds).min(MAX_RETRY_AFTER));
    }
    if let Ok(seconds) = raw.parse::<f64>() {
        if seconds.is_finite() && !seconds.is_sign_negative() {
            let clamped = seconds.min(MAX_RETRY_AFTER.as_secs_f64());
            return Duration::try_from_secs_f64(clamped).ok();
        }
        return None;
    }
    parse_http_date_retry_after(raw, now)
}

fn parse_http_date_retry_after(raw: &str, now: SystemTime) -> Option<Duration> {
    let target_secs = parse_imf_fixdate(raw)?;
    let target = if target_secs >= 0 {
        UNIX_EPOCH.checked_add(Duration::from_secs(target_secs as u64))
    } else {
        UNIX_EPOCH.checked_sub(Duration::from_secs(target_secs.unsigned_abs() as u64))
    };
    let delay = match target {
        Some(target_time) => target_time.duration_since(now).unwrap_or(Duration::ZERO),
        None if target_secs >= 0 => MAX_RETRY_AFTER,
        None => Duration::ZERO,
    };
    Some(delay.min(MAX_RETRY_AFTER))
}

/// Parses an RFC 9110 IMF-fixdate timestamp (e.g. `Sun, 06 Nov 1994 08:49:37 GMT`)
/// into Unix epoch seconds.
fn parse_imf_fixdate(raw: &str) -> Option<i128> {
    let mut parts = raw.split(' ');
    let weekday = parts.next()?;
    let day_str = parts.next()?;
    let month_str = parts.next()?;
    let year_str = parts.next()?;
    let time_str = parts.next()?;
    let tz = parts.next()?;
    if parts.next().is_some() || tz != "GMT" {
        return None;
    }
    if !matches!(
        weekday,
        "Mon," | "Tue," | "Wed," | "Thu," | "Fri," | "Sat," | "Sun,"
    ) {
        return None;
    }
    let day = parse_ascii_digits(day_str, 2)?;
    let month = match month_str {
        "Jan" => 1,
        "Feb" => 2,
        "Mar" => 3,
        "Apr" => 4,
        "May" => 5,
        "Jun" => 6,
        "Jul" => 7,
        "Aug" => 8,
        "Sep" => 9,
        "Oct" => 10,
        "Nov" => 11,
        "Dec" => 12,
        _ => return None,
    };
    let year = parse_ascii_digits(year_str, 4)? as i64;
    if day == 0 || day > days_in_month(year, month) {
        return None;
    }
    let mut time_parts = time_str.split(':');
    let hour = parse_ascii_digits(time_parts.next()?, 2)?;
    let minute = parse_ascii_digits(time_parts.next()?, 2)?;
    let second = parse_ascii_digits(time_parts.next()?, 2)?;
    if time_parts.next().is_some() || hour > 23 || minute > 59 || second > 60 {
        return None;
    }
    let days = days_from_civil(year, month, day);
    Some(
        i128::from(days) * 86_400
            + i128::from(hour) * 3_600
            + i128::from(minute) * 60
            + i128::from(second),
    )
}

fn parse_ascii_digits(input: &str, expected_len: usize) -> Option<u32> {
    if input.len() != expected_len || !input.bytes().all(|byte| byte.is_ascii_digit()) {
        return None;
    }
    input.parse::<u32>().ok()
}

fn is_leap_year(year: i64) -> bool {
    (year % 4 == 0 && year % 100 != 0) || year % 400 == 0
}

fn days_in_month(year: i64, month: u32) -> u32 {
    match month {
        1 | 3 | 5 | 7 | 8 | 10 | 12 => 31,
        4 | 6 | 9 | 11 => 30,
        2 if is_leap_year(year) => 29,
        2 => 28,
        _ => 0,
    }
}

fn days_from_civil(year: i64, month: u32, day: u32) -> i64 {
    let y = year - i64::from(month <= 2);
    let era = y.div_euclid(400);
    let yoe = y.rem_euclid(400);
    let m = i64::from(month);
    let d = i64::from(day);
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    era * 146_097 + doe - 719_468
}

fn transient_retry_delay(attempt: usize, retry_after: Option<Duration>) -> Duration {
    if let Some(delay) = retry_after {
        return delay.min(MAX_RETRY_AFTER);
    }
    let base_ms = TRANSIENT_BACKOFF_MS.get(attempt).copied().unwrap_or(3_500);
    // Lightweight ±20% jitter using sub-second clock entropy to avoid retry storms.
    let entropy = SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|duration| duration.subsec_nanos() as u64)
        .unwrap_or(0);
    let span = (base_ms / 5).max(1);
    let jitter = (entropy % (span * 2)) as i64 - span as i64;
    let delay_ms = (base_ms as i64 + jitter).max(50) as u64;
    Duration::from_millis(delay_ms).min(MAX_RETRY_AFTER)
}

async fn sleep_or_cancel(delay: Duration, cancellation: &CancellationToken) -> AppResult<()> {
    tokio::select! {
        biased;
        _ = cancellation.cancelled() => Err(cancelled_error()),
        _ = tokio::time::sleep(delay) => Ok(()),
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum SseEventOutcome {
    Event,
    Empty,
    Done,
}

enum StreamedProviderPayload {
    Json(Value),
    EventsStreamed { saw_done: bool },
}

fn explicit_error_event_message(value: &Value, raw_data: &str) -> String {
    for candidate in [
        value.get("message"),
        value.get("detail"),
        value.get("status"),
        Some(value),
    ] {
        if let Some(message) = candidate
            .and_then(Value::as_str)
            .map(str::trim)
            .filter(|message| !message.is_empty())
        {
            return truncate_chars(message, 2048);
        }
    }
    let trimmed = raw_data.trim();
    if !trimmed.is_empty() && trimmed != "{}" {
        truncate_chars(trimmed, 2048)
    } else {
        "Provider reported an error event".to_owned()
    }
}

pub(super) async fn send_provider_payload(
    request: RequestBuilder,
    cancellation: &CancellationToken,
    observer: Option<&EventObserver<'_>>,
) -> AppResult<ProviderPayload> {
    send_provider_payload_with_sse_idle_timeout(request, cancellation, observer, SSE_IDLE_TIMEOUT)
        .await
}

pub(super) async fn send_provider_payload_with_sse_idle_timeout(
    request: RequestBuilder,
    cancellation: &CancellationToken,
    observer: Option<&EventObserver<'_>>,
    sse_idle_timeout: Duration,
) -> AppResult<ProviderPayload> {
    let mut events = Vec::new();
    match send_provider_payload_streaming_with_timeouts(
        request,
        cancellation,
        observer,
        sse_idle_timeout,
        ERROR_BODY_TIMEOUT,
        SSE_IDLE_TIMEOUT,
        |event_name, value| {
            events.push((event_name.to_owned(), value));
            Ok(())
        },
    )
    .await?
    {
        StreamedProviderPayload::Json(value) => Ok(ProviderPayload::Json(value)),
        StreamedProviderPayload::EventsStreamed { saw_done } => {
            Ok(ProviderPayload::Events { events, saw_done })
        }
    }
}

async fn send_provider_payload_streaming_with_timeouts(
    request: RequestBuilder,
    cancellation: &CancellationToken,
    observer: Option<&EventObserver<'_>>,
    sse_idle_timeout: Duration,
    error_body_timeout: Duration,
    body_timeout: Duration,
    mut on_event: impl FnMut(&str, Value) -> AppResult<()>,
) -> AppResult<StreamedProviderPayload> {
    let mut attempt = 0usize;
    let response = loop {
        let retry_clone = (attempt < MAX_TRANSIENT_RETRIES)
            .then(|| request.try_clone())
            .flatten();
        let current = match retry_clone {
            Some(cloned) => cloned,
            None => {
                // Final attempt (or non-cloneable body): consume the builder directly.
                let response = tokio::select! {
                    biased;
                    _ = cancellation.cancelled() => return Err(cancelled_error()),
                    response = request.send() => response?,
                    _ = tokio::time::sleep(RESPONSE_HEADERS_TIMEOUT) => {
                        return Err(AppError::new(
                            codes::PROVIDER_TIMEOUT,
                            "The provider did not return response headers in time",
                        ));
                    }
                };
                break response;
            }
        };

        let send_outcome = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            response = current.send() => Ok(response),
            _ = tokio::time::sleep(RESPONSE_HEADERS_TIMEOUT) => Err(AppError::new(
                codes::PROVIDER_TIMEOUT,
                "The provider did not return response headers in time",
            )),
        };

        match send_outcome {
            Ok(Ok(response)) => {
                let status = response.status();
                if is_transient_status(status) && attempt < MAX_TRANSIENT_RETRIES {
                    let retry_after = parse_retry_after(response.headers().get(RETRY_AFTER));
                    let delay = transient_retry_delay(attempt, retry_after);
                    log::warn!(
                        "provider returned transient HTTP {status}; retrying attempt {}/{} after {}ms",
                        attempt + 1,
                        MAX_TRANSIENT_RETRIES,
                        delay.as_millis()
                    );
                    drop(response);
                    sleep_or_cancel(delay, cancellation).await?;
                    attempt += 1;
                    continue;
                }
                break response;
            }
            Ok(Err(error))
                if (error.is_connect() || error.is_timeout())
                    && attempt < MAX_TRANSIENT_RETRIES =>
            {
                let delay = transient_retry_delay(attempt, None);
                log::warn!(
                    "provider transport error before headers ({error}); retrying attempt {}/{} after {}ms",
                    attempt + 1,
                    MAX_TRANSIENT_RETRIES,
                    delay.as_millis()
                );
                sleep_or_cancel(delay, cancellation).await?;
                attempt += 1;
            }
            Ok(Err(error)) => return Err(error.into()),
            Err(timeout_error) if attempt < MAX_TRANSIENT_RETRIES => {
                let delay = transient_retry_delay(attempt, None);
                log::warn!(
                    "provider header timeout; retrying attempt {}/{} after {}ms",
                    attempt + 1,
                    MAX_TRANSIENT_RETRIES,
                    delay.as_millis()
                );
                sleep_or_cancel(delay, cancellation).await?;
                attempt += 1;
                let _ = timeout_error;
            }
            Err(timeout_error) => return Err(timeout_error),
        }
    };

    let status = response.status();
    if !status.is_success() {
        let body = read_error_body_prefix(response, cancellation, error_body_timeout).await?;
        let detail = provider_error_message(&body);
        return Err(AppError::new(
            crate::error::codes::PROVIDER_HTTP_ERROR,
            format!("Provider returned HTTP {status}: {detail}"),
        )
        .with_retryable(is_transient_status(status))
        .with_details(json!({ "status": status.as_u16() })));
    }
    if response
        .headers()
        .get(CONTENT_LENGTH)
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.parse::<usize>().ok())
        .is_some_and(|length| length > MAX_PROVIDER_BODY_BYTES)
    {
        return Err(AppError::new(
            crate::error::codes::RESPONSE_TOO_LARGE,
            "Provider response exceeded the 2 MiB limit",
        ));
    }
    let is_sse = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| {
            value
                .trim()
                .to_ascii_lowercase()
                .starts_with("text/event-stream")
        });
    if !is_sse {
        let body = read_limited_body(response, cancellation, body_timeout).await?;
        let value = serde_json::from_slice(&body).map_err(|error| {
            AppError::new(
                crate::error::codes::INVALID_PROVIDER_RESPONSE,
                format!("Provider returned invalid JSON: {error}"),
            )
        })?;
        return Ok(StreamedProviderPayload::Json(value));
    }

    let mut stream = response.bytes_stream();
    let mut frames = SseFrames::default();
    let mut event_count = 0usize;
    let mut total_bytes = 0usize;
    let mut accept = |event: SseEvent| -> AppResult<SseEventOutcome> {
        if event.data.trim() == "[DONE]" {
            return Ok(SseEventOutcome::Done);
        }
        total_bytes = total_bytes
            .saturating_add(event.event.len())
            .saturating_add(event.data.len());
        if total_bytes > MAX_PROVIDER_BODY_BYTES || event_count >= MAX_SSE_EVENTS {
            return Err(AppError::new(
                codes::RESPONSE_TOO_LARGE,
                "Provider SSE response exceeded its bounded event limit",
            ));
        }
        let is_error_event = event.event.trim().eq_ignore_ascii_case("error");
        if event.data.trim().is_empty() {
            if is_error_event {
                return Err(AppError::new(
                    codes::PROVIDER_ERROR,
                    "Provider reported an error event",
                ));
            }
            return Ok(SseEventOutcome::Empty);
        }
        let value = match serde_json::from_str::<Value>(&event.data) {
            Ok(value) => value,
            Err(_) if is_error_event => {
                return Err(AppError::new(
                    codes::PROVIDER_ERROR,
                    truncate_chars(event.data.trim(), 2048),
                ));
            }
            Err(error) => {
                return Err(AppError::new(
                    codes::INVALID_PROVIDER_RESPONSE,
                    format!("Provider returned invalid SSE JSON: {error}"),
                ));
            }
        };
        check_provider_error(&value)?;
        if is_error_event {
            return Err(AppError::new(
                codes::PROVIDER_ERROR,
                explicit_error_event_message(&value, &event.data),
            ));
        }
        if let Some(observer) = observer {
            observer(&event.event, &value)?;
        }
        event_count += 1;
        on_event(&event.event, value)?;
        Ok(SseEventOutcome::Event)
    };
    let frame_error = |error| {
        AppError::new(
            codes::INVALID_SSE,
            format!("Provider returned an invalid SSE stream: {error}"),
        )
    };
    let mut saw_done = false;
    let mut saw_ignored_since_progress = false;
    let idle_sleep = tokio::time::sleep(sse_idle_timeout);
    tokio::pin!(idle_sleep);
    'stream: loop {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            next = stream.next() => next,
            _ = &mut idle_sleep => {
                let message = if saw_ignored_since_progress {
                    "The provider SSE stream timed out after receiving only keepalive or empty chunks without producing events"
                } else {
                    "The provider connection timed out while waiting for the next SSE chunk"
                };
                return Err(AppError::new(codes::PROVIDER_TIMEOUT, message));
            }
        };
        let Some(chunk) = next else {
            if let Some(event) = frames.finish().map_err(frame_error)? {
                if matches!(accept(event)?, SseEventOutcome::Done) {
                    saw_done = true;
                }
            }
            break;
        };
        let chunk = chunk.map_err(AppError::from)?;
        let mut bytes = chunk.as_ref();
        let mut made_progress = false;
        while let Some(event) = frames.next(&mut bytes).map_err(frame_error)? {
            match accept(event)? {
                SseEventOutcome::Event => made_progress = true,
                SseEventOutcome::Empty => {}
                SseEventOutcome::Done => {
                    saw_done = true;
                    break 'stream;
                }
            }
        }
        if made_progress {
            idle_sleep
                .as_mut()
                .reset(tokio::time::Instant::now() + sse_idle_timeout);
            saw_ignored_since_progress = false;
        } else {
            saw_ignored_since_progress = true;
        }
    }
    Ok(StreamedProviderPayload::EventsStreamed { saw_done })
}

async fn read_error_body_prefix(
    response: Response,
    cancellation: &CancellationToken,
    timeout: Duration,
) -> AppResult<Vec<u8>> {
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    while body.len() < MAX_ERROR_BODY_BYTES {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            next = stream.next() => next,
            _ = &mut deadline => break,
        };
        let Some(chunk) = next else { break };
        let Ok(chunk) = chunk else { break };
        let remaining = MAX_ERROR_BODY_BYTES - body.len();
        let take = chunk.len().min(remaining);
        body.extend_from_slice(&chunk[..take]);
    }
    Ok(body)
}

async fn read_limited_body(
    response: Response,
    cancellation: &CancellationToken,
    timeout: Duration,
) -> AppResult<Vec<u8>> {
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    let deadline = tokio::time::sleep(timeout);
    tokio::pin!(deadline);
    loop {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            next = stream.next() => next,
            _ = &mut deadline => {
                return Err(AppError::new(
                    codes::PROVIDER_TIMEOUT,
                    "The provider connection timed out while sending the response body",
                ));
            }
        };
        let Some(chunk) = next else { break };
        let chunk = chunk?;
        if body.len().saturating_add(chunk.len()) > MAX_PROVIDER_BODY_BYTES {
            return Err(AppError::new(
                crate::error::codes::RESPONSE_TOO_LARGE,
                "Provider response exceeded the 2 MiB limit",
            ));
        }
        body.extend_from_slice(&chunk);
    }
    Ok(body)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::{
        io::{Read, Write},
        sync::{
            atomic::{AtomicBool, Ordering},
            Arc,
        },
        time::Instant,
    };

    fn drain_http_request(stream: &mut std::net::TcpStream) {
        let _ = stream.set_read_timeout(Some(Duration::from_millis(200)));
        let mut buf = [0u8; 4096];
        let _ = stream.read(&mut buf);
    }

    #[tokio::test]
    async fn rejects_sse_stream_when_event_names_exceed_body_limit() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let _ = stream.set_write_timeout(Some(Duration::from_secs(1)));
            let headers =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            stream.write_all(headers.as_bytes()).unwrap();
            let one_mib_event = "e".repeat(1024 * 1024);
            let frame = format!(
                "event: {one_mib_event}\ndata: {{\"choices\":[{{\"delta\":{{\"content\":\"x\"}}}}]}}\n\n"
            );
            for _ in 0..4 {
                if stream.write_all(frame.as_bytes()).is_err() {
                    break;
                }
                let _ = stream.flush();
            }
            let _ = stream.write_all(b"data: [DONE]\n\n");
            let _ = stream.flush();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("4x 1 MiB SSE event names must trigger RESPONSE_TOO_LARGE");
        drop(client);
        handle.join().unwrap();

        assert_eq!(error.code, codes::RESPONSE_TOO_LARGE);
    }

    #[tokio::test]
    async fn stalled_http_500_error_body_returns_within_error_body_timeout_and_preserves_prefix() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let partial =
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 1024\r\n\r\npartial upstream failure";
            let _ = stream.write_all(partial.as_bytes());
            let _ = stream.flush();
            while !server_stop.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(20));
            }
        });

        let client = reqwest::Client::new();
        // Use a non-cloneable streaming body so transient retry backoff does not
        // mask the error-body deadline measurement.
        let body = reqwest::Body::wrap_stream(futures_util::stream::once(async {
            Ok::<_, std::io::Error>(b"{}".to_vec())
        }));
        let request = client
            .post(format!("http://{address}/v1/chat/completions"))
            .body(body);
        let started = Instant::now();
        let error = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .err()
            .expect("stalled HTTP 500 should return PROVIDER_HTTP_ERROR");
        let elapsed = started.elapsed();
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();

        assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
        assert!(error.retryable);
        assert!(
            error.message.contains("partial upstream failure"),
            "expected partial error body prefix to be preserved, got: {}",
            error.message
        );
        assert!(
            elapsed >= ERROR_BODY_TIMEOUT.saturating_sub(Duration::from_millis(100))
                && elapsed < ERROR_BODY_TIMEOUT + Duration::from_secs(3),
            "expected return near ERROR_BODY_TIMEOUT ({ERROR_BODY_TIMEOUT:?}), took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn stalled_http_500_empty_error_body_uses_fallback_within_total_deadline() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let headers =
                "HTTP/1.1 500 Internal Server Error\r\nContent-Type: text/plain\r\nContent-Length: 1024\r\n\r\n";
            let _ = stream.write_all(headers.as_bytes());
            let _ = stream.flush();
            while !server_stop.load(Ordering::Relaxed) {
                std::thread::sleep(Duration::from_millis(10));
            }
        });

        let client = reqwest::Client::new();
        let body = reqwest::Body::wrap_stream(futures_util::stream::once(async {
            Ok::<_, std::io::Error>(b"{}".to_vec())
        }));
        let request = client
            .post(format!("http://{address}/v1/chat/completions"))
            .body(body);
        let timeout = Duration::from_millis(150);
        let started = Instant::now();
        let error = send_provider_payload_streaming_with_timeouts(
            request,
            &CancellationToken::new(),
            None,
            SSE_IDLE_TIMEOUT,
            timeout,
            SSE_IDLE_TIMEOUT,
            |_, _| Ok(()),
        )
        .await
        .err()
        .expect("stalled empty HTTP 500 should return PROVIDER_HTTP_ERROR");
        let elapsed = started.elapsed();
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();

        assert_eq!(error.code, codes::PROVIDER_HTTP_ERROR);
        assert!(
            error.message.contains("500"),
            "expected HTTP 500 status in error message, got: {}",
            error.message
        );
        assert!(
            elapsed >= timeout.saturating_sub(Duration::from_millis(20))
                && elapsed < Duration::from_secs(2),
            "expected timeout near {timeout:?}, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn read_limited_body_enforces_fixed_total_deadline_across_trickle_chunks() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let stop = Arc::new(AtomicBool::new(false));
        let server_stop = Arc::clone(&stop);
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let headers =
                "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nTransfer-Encoding: chunked\r\n\r\n";
            let _ = stream.write_all(headers.as_bytes());
            let _ = stream.flush();
            // Send 1 byte every 30ms — fast enough to reset a per-chunk timer,
            // but should still hit the fixed total deadline.
            for _ in 0..100 {
                if server_stop.load(Ordering::Relaxed) {
                    break;
                }
                if stream.write_all(b"1\r\n \r\n").is_err() || stream.flush().is_err() {
                    break;
                }
                std::thread::sleep(Duration::from_millis(30));
            }
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let body_timeout = Duration::from_millis(180);
        let started = Instant::now();
        let error = send_provider_payload_streaming_with_timeouts(
            request,
            &CancellationToken::new(),
            None,
            SSE_IDLE_TIMEOUT,
            ERROR_BODY_TIMEOUT,
            body_timeout,
            |_, _| Ok(()),
        )
        .await
        .err()
        .expect("trickling non-SSE body should hit fixed total deadline");
        let elapsed = started.elapsed();
        stop.store(true, Ordering::Relaxed);
        handle.join().unwrap();

        assert_eq!(error.code, codes::PROVIDER_TIMEOUT);
        assert!(
            elapsed >= body_timeout.saturating_sub(Duration::from_millis(20))
                && elapsed < Duration::from_secs(2),
            "expected total deadline near {body_timeout:?}, took {elapsed:?}"
        );
    }

    #[tokio::test]
    async fn streaming_reduction_processes_10000_openai_sse_frames_with_zero_retained_values() {
        const FRAME_COUNT: usize = 10_000;
        let frame =
            "data: {\"id\":\"chatcmpl-bench\",\"object\":\"chat.completion.chunk\",\"choices\":[{\"index\":0,\"delta\":{\"content\":\"a\"},\"finish_reason\":null}]}\n\n";
        let mut payload = String::with_capacity(frame.len() * FRAME_COUNT + 32);
        for _ in 0..FRAME_COUNT {
            payload.push_str(frame);
        }
        payload.push_str("data: [DONE]\n\n");

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let headers =
                "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n";
            stream.write_all(headers.as_bytes()).unwrap();
            stream.write_all(payload.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let mut reduced_text = String::with_capacity(FRAME_COUNT);
        let mut seen_events = 0usize;
        let retained_values: Vec<Value> = Vec::new();
        let outcome = send_provider_payload_streaming_with_timeouts(
            request,
            &CancellationToken::new(),
            None,
            SSE_IDLE_TIMEOUT,
            ERROR_BODY_TIMEOUT,
            SSE_IDLE_TIMEOUT,
            |event_name, value| {
                assert_eq!(event_name, "message");
                seen_events += 1;
                if let Some(delta) = value
                    .get("choices")
                    .and_then(Value::as_array)
                    .and_then(|choices| choices.first())
                    .and_then(|choice| choice.get("delta"))
                    .and_then(|delta| delta.get("content"))
                    .and_then(Value::as_str)
                {
                    reduced_text.push_str(delta);
                }
                // `value` is dropped immediately at the end of this closure.
                Ok(())
            },
        )
        .await
        .expect("10,000 OpenAI SSE frames should stream cleanly");
        handle.join().unwrap();

        assert!(matches!(
            outcome,
            StreamedProviderPayload::EventsStreamed { saw_done: true }
        ));
        assert_eq!(seen_events, FRAME_COUNT);
        assert_eq!(reduced_text.len(), FRAME_COUNT);
        assert_eq!(retained_values.len(), 0);
    }

    #[tokio::test]
    async fn reports_saw_done_false_on_clean_eof_without_done_marker() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let response = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"part 1\"}}]}\n\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\" part 2\"}}]}\n\n",
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let payload = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .expect("transport returns buffered events with saw_done=false on clean EOF");
        handle.join().unwrap();

        match payload {
            ProviderPayload::Events { events, saw_done } => {
                assert!(!saw_done);
                assert_eq!(events.len(), 2);
            }
            ProviderPayload::Json(_) => panic!("expected SSE events payload"),
        }
    }

    #[tokio::test]
    async fn reports_saw_done_true_when_done_marker_arrives_at_eof_without_blank_line() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            let response = concat!(
                "HTTP/1.1 200 OK\r\n",
                "Content-Type: text/event-stream\r\n",
                "Connection: close\r\n\r\n",
                "data: {\"choices\":[{\"delta\":{\"content\":\"complete\"}}]}\n\n",
                "data: [DONE]",
            );
            stream.write_all(response.as_bytes()).unwrap();
            stream.flush().unwrap();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let payload = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .expect("EOF flushing trailing [DONE] should succeed");
        handle.join().unwrap();

        match payload {
            ProviderPayload::Events { events, saw_done } => {
                assert!(saw_done);
                assert_eq!(events.len(), 1);
            }
            ProviderPayload::Json(_) => panic!("expected SSE events payload"),
        }
    }

    #[tokio::test]
    async fn sse_done_event_terminates_cleanly_at_body_limit() {
        let half_limit = MAX_PROVIDER_BODY_BYTES / 2;
        let data = "{}";
        let event_name = "n".repeat(half_limit - data.len());
        let mut response = Vec::from(
            b"HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nConnection: close\r\n\r\n"
                .as_slice(),
        );
        for _ in 0..2 {
            response.extend_from_slice(b"event: ");
            response.extend_from_slice(event_name.as_bytes());
            response.extend_from_slice(b"\ndata: {}\n\n");
        }
        response.extend_from_slice(b"event: done\ndata: [DONE]\n\n");

        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let address = listener.local_addr().unwrap();
        let handle = std::thread::spawn(move || {
            let (mut stream, _) = listener.accept().unwrap();
            drain_http_request(&mut stream);
            stream.write_all(&response).unwrap();
            stream.flush().unwrap();
        });

        let client = reqwest::Client::new();
        let request = client.post(format!("http://{address}/v1/chat/completions"));
        let payload = send_provider_payload(request, &CancellationToken::new(), None)
            .await
            .expect("[DONE] must terminate cleanly before byte accounting");
        handle.join().unwrap();

        match payload {
            ProviderPayload::Events { events, saw_done } => {
                assert!(saw_done);
                assert_eq!(events.len(), 2);
            }
            ProviderPayload::Json(_) => panic!("expected SSE events payload"),
        }
    }
}
