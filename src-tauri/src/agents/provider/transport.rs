use super::*;

pub(super) async fn send_provider_payload(
    request: RequestBuilder,
    cancellation: &CancellationToken,
    observer: Option<&EventObserver<'_>>,
) -> AppResult<ProviderPayload> {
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
        ));
    }
    let is_sse = response
        .headers()
        .get(CONTENT_TYPE)
        .and_then(|value| value.to_str().ok())
        .is_some_and(|value| value.to_ascii_lowercase().starts_with("text/event-stream"));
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
