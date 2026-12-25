use super::*;
use reqwest::header::RETRY_AFTER;
use std::time::{Duration, SystemTime, UNIX_EPOCH};

const MAX_TRANSIENT_RETRIES: usize = 3;
const MAX_RETRY_AFTER: Duration = Duration::from_secs(15);
const TRANSIENT_BACKOFF_MS: [u64; MAX_TRANSIENT_RETRIES] = [500, 1_500, 3_500];

pub(super) fn is_transient_status(status: reqwest::StatusCode) -> bool {
    matches!(status.as_u16(), 408 | 429 | 500 | 502 | 503 | 504 | 529)
}

pub(super) fn parse_retry_after(value: Option<&reqwest::header::HeaderValue>) -> Option<Duration> {
    let raw = value?.to_str().ok()?.trim();
    if let Ok(seconds) = raw.parse::<u64>() {
        return Some(Duration::from_secs(seconds).min(MAX_RETRY_AFTER));
    }
    if let Ok(seconds) = raw.parse::<f64>() {
        if seconds.is_finite() && seconds >= 0.0 {
            return Some(Duration::from_secs_f64(seconds).min(MAX_RETRY_AFTER));
        }
    }
    None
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

pub(super) async fn send_provider_payload(
    request: RequestBuilder,
    cancellation: &CancellationToken,
    observer: Option<&EventObserver<'_>>,
) -> AppResult<ProviderPayload> {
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
    if !status.is_success() {
        let body = read_limited_body(response, cancellation).await?;
        let detail = provider_error_message(&body);
        return Err(AppError::new(
            crate::error::codes::PROVIDER_HTTP_ERROR,
            format!("Provider returned HTTP {status}: {detail}"),
        )
        .with_details(json!({ "status": status.as_u16() })));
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
        let body = read_limited_body(response, cancellation).await?;
        let value = serde_json::from_slice(&body).map_err(|error| {
            AppError::new(
                crate::error::codes::INVALID_PROVIDER_RESPONSE,
                format!("Provider returned invalid JSON: {error}"),
            )
        })?;
        return Ok(ProviderPayload::Json(value));
    }

    let mut stream = response.bytes_stream();
    let mut frames = SseFrames::default();
    let mut events = Vec::new();
    let mut total_bytes = 0usize;
    let mut accept = |event: SseEvent| -> AppResult<bool> {
        if event.data.trim() == "[DONE]" {
            return Ok(false);
        }
        total_bytes = total_bytes.saturating_add(event.data.len());
        if total_bytes > MAX_PROVIDER_BODY_BYTES || events.len() >= MAX_SSE_EVENTS {
            return Err(AppError::new(
                codes::RESPONSE_TOO_LARGE,
                "Provider SSE response exceeded its bounded event limit",
            ));
        }
        if event.data.trim().is_empty() {
            return Ok(true);
        }
        let value = serde_json::from_str::<Value>(&event.data).map_err(|error| {
            AppError::new(
                codes::INVALID_PROVIDER_RESPONSE,
                format!("Provider returned invalid SSE JSON: {error}"),
            )
        })?;
        if let Some(observer) = observer {
            observer(&event.event, &value)?;
        }
        events.push((event.event, value));
        Ok(true)
    };
    let frame_error = |error| {
        AppError::new(
            codes::INVALID_SSE,
            format!("Provider returned an invalid SSE stream: {error}"),
        )
    };
    'stream: loop {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            next = stream.next() => next,
            _ = tokio::time::sleep(SSE_IDLE_TIMEOUT) => {
                return Err(AppError::new(
                    codes::PROVIDER_TIMEOUT,
                    "The provider connection timed out while waiting for the next SSE chunk",
                ));
            }
        };
        let Some(chunk) = next else {
            if let Some(event) = frames.finish().map_err(frame_error)? {
                accept(event)?;
            }
            break;
        };
        let chunk = chunk.map_err(|error| frame_error(std::io::Error::other(error)))?;
        let mut bytes = chunk.as_ref();
        while let Some(event) = frames.next(&mut bytes).map_err(frame_error)? {
            if !accept(event)? {
                break 'stream;
            }
        }
    }
    Ok(ProviderPayload::Events(events))
}

async fn read_limited_body(
    response: Response,
    cancellation: &CancellationToken,
) -> AppResult<Vec<u8>> {
    let mut stream = response.bytes_stream();
    let mut body = Vec::new();
    loop {
        let next = tokio::select! {
            biased;
            _ = cancellation.cancelled() => return Err(cancelled_error()),
            next = stream.next() => next,
            _ = tokio::time::sleep(SSE_IDLE_TIMEOUT) => {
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
