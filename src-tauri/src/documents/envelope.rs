use crate::error::{AppError, AppResult};
use serde::{de::DeserializeOwned, Serialize};

const MAGIC: &[u8; 4] = b"WAE1";
const HEADER_BYTES: usize = 8;
const MAX_METADATA_BYTES: usize = 1024 * 1024;

pub fn encode<T: Serialize>(metadata: &T, payload: &[u8]) -> AppResult<Vec<u8>> {
    let (metadata, metadata_len, header_len) = serialize_metadata(metadata)?;
    let capacity = header_len.checked_add(payload.len()).ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 envelope is too large",
        )
    })?;
    let mut output = Vec::with_capacity(capacity);
    output.extend_from_slice(MAGIC);
    output.extend_from_slice(&metadata_len.to_le_bytes());
    output.extend_from_slice(&metadata);
    output.extend_from_slice(payload);
    Ok(output)
}

/// Encodes a WAE1 envelope in-place inside an owned payload buffer, avoiding a
/// second full-size allocation for large binary IPC responses.
pub fn encode_owned<T: Serialize>(metadata: &T, payload: Vec<u8>) -> AppResult<Vec<u8>> {
    encode_into_prefixed(metadata, payload, 0)
}

pub fn encode_into_prefixed<T: Serialize>(
    metadata: &T,
    mut buffer: Vec<u8>,
    payload_offset: usize,
) -> AppResult<Vec<u8>> {
    if payload_offset > buffer.len() {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 payload offset exceeds buffer length",
        ));
    }
    let (metadata, metadata_len, header_len) = serialize_metadata(metadata)?;
    let payload_len = buffer.len() - payload_offset;
    let total_len = header_len.checked_add(payload_len).ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 envelope is too large",
        )
    })?;

    if payload_offset < header_len {
        let extra = header_len - payload_offset;
        buffer.reserve_exact(extra);
        buffer.resize(total_len, 0);
        if payload_len > 0 {
            buffer.copy_within(payload_offset..payload_offset + payload_len, header_len);
        }
    } else if payload_offset > header_len {
        if payload_len > 0 {
            buffer.copy_within(payload_offset.., header_len);
        }
        buffer.truncate(total_len);
    }

    write_header(&mut buffer, metadata_len, &metadata);
    Ok(buffer)
}

fn serialize_metadata<T: Serialize>(metadata: &T) -> AppResult<(Vec<u8>, u32, usize)> {
    let metadata = serde_json::to_vec(metadata)?;
    if metadata.len() > MAX_METADATA_BYTES {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 metadata exceeds the 1 MiB limit",
        ));
    }
    let metadata_len = u32::try_from(metadata.len()).map_err(|_| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 metadata length is invalid",
        )
    })?;
    let header_len = HEADER_BYTES.checked_add(metadata.len()).ok_or_else(|| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 envelope is too large",
        )
    })?;
    Ok((metadata, metadata_len, header_len))
}

fn write_header(output: &mut [u8], metadata_len: u32, metadata: &[u8]) {
    output[..MAGIC.len()].copy_from_slice(MAGIC);
    output[MAGIC.len()..HEADER_BYTES].copy_from_slice(&metadata_len.to_le_bytes());
    output[HEADER_BYTES..HEADER_BYTES + metadata.len()].copy_from_slice(metadata);
}

pub fn decode<T: DeserializeOwned>(data: &[u8], max_payload_bytes: usize) -> AppResult<(T, &[u8])> {
    if data.len() < HEADER_BYTES || &data[..MAGIC.len()] != MAGIC {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "Binary IPC payload is not a WAE1 envelope",
        ));
    }
    let metadata_len = u32::from_le_bytes(data[4..8].try_into().map_err(|_| {
        AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 header is truncated",
        )
    })?) as usize;
    if metadata_len > MAX_METADATA_BYTES {
        return Err(AppError::new(
            crate::error::codes::INVALID_BINARY,
            "WAE1 metadata exceeds the 1 MiB limit",
        ));
    }
    let payload_offset = HEADER_BYTES
        .checked_add(metadata_len)
        .filter(|offset| *offset <= data.len())
        .ok_or_else(|| {
            AppError::new(
                crate::error::codes::INVALID_BINARY,
                "WAE1 metadata is truncated",
            )
        })?;
    let payload = &data[payload_offset..];
    if payload.len() > max_payload_bytes {
        return Err(AppError::new(
            crate::error::codes::FILE_TOO_LARGE,
            format!("WAE1 payload exceeds the {max_payload_bytes} byte limit"),
        ));
    }
    let metadata = serde_json::from_slice(&data[HEADER_BYTES..payload_offset])?;
    Ok((metadata, payload))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde::{Deserialize, Serialize};

    #[derive(Debug, Deserialize, PartialEq, Serialize)]
    struct Metadata {
        action: String,
        index: usize,
    }

    #[test]
    fn round_trips_metadata_and_raw_payload() {
        let metadata = Metadata {
            action: "edit".into(),
            index: 4,
        };
        let bytes = encode(&metadata, &[0, 1, 254, 255]).unwrap();
        let owned = encode_owned(&metadata, vec![0, 1, 254, 255]).unwrap();
        assert_eq!(owned, bytes);
        let (decoded, payload) = decode::<Metadata>(&bytes, 4).unwrap();
        assert_eq!(decoded, metadata);
        assert_eq!(payload, [0, 1, 254, 255]);
    }

    #[test]
    fn rejects_bad_magic_truncation_and_payload_limit() {
        assert!(decode::<Metadata>(b"JSON", 10).is_err());
        assert!(decode::<Metadata>(b"WAE1\xff\xff\xff\x7f{}", 10).is_err());
        let bytes = encode(
            &Metadata {
                action: "edit".into(),
                index: 0,
            },
            &[1, 2],
        )
        .unwrap();
        assert!(decode::<Metadata>(&bytes, 1).is_err());
    }

    #[test]
    fn encode_owned_and_prefixed_match_encode_byte_for_byte() {
        let metadata = Metadata {
            action: "edit".into(),
            index: 7,
        };
        let payload = vec![0_u8, 1, 2, 127, 128, 254, 255];
        let expected = encode(&metadata, &payload).unwrap();

        let owned = encode_owned(&metadata, payload.clone()).unwrap();
        assert_eq!(owned, expected);

        let empty_expected = encode(&metadata, &[]).unwrap();
        assert_eq!(encode_owned(&metadata, Vec::new()).unwrap(), empty_expected);

        let header_len = expected.len() - payload.len();

        // Exact header offset: writes header in place without reallocating or copying payload.
        let mut exact_prefixed = vec![0_u8; header_len];
        exact_prefixed.extend_from_slice(&payload);
        let original_ptr = exact_prefixed.as_ptr();
        let encoded_exact = encode_into_prefixed(&metadata, exact_prefixed, header_len).unwrap();
        assert_eq!(encoded_exact.as_ptr(), original_ptr);
        assert_eq!(encoded_exact, expected);

        // Over-reserved prefix: shifts left in place and truncates.
        let mut over_prefixed = vec![0xAA_u8; header_len + 13];
        over_prefixed.extend_from_slice(&payload);
        let encoded_over = encode_into_prefixed(&metadata, over_prefixed, header_len + 13).unwrap();
        assert_eq!(encoded_over, expected);

        // Under-reserved prefix: grows and shifts right.
        let mut under_prefixed = vec![0xBB_u8; 4];
        under_prefixed.extend_from_slice(&payload);
        let encoded_under = encode_into_prefixed(&metadata, under_prefixed, 4).unwrap();
        assert_eq!(encoded_under, expected);
    }

    #[test]
    fn encode_rejects_oversized_metadata_and_invalid_payload_offset() {
        let oversized = Metadata {
            action: "x".repeat(MAX_METADATA_BYTES + 1),
            index: 0,
        };

        let slice_err = encode(&oversized, &[1, 2, 3]).unwrap_err();
        assert_eq!(slice_err.code, crate::error::codes::INVALID_BINARY);

        let owned_err = encode_owned(&oversized, vec![1, 2, 3]).unwrap_err();
        assert_eq!(owned_err.code, crate::error::codes::INVALID_BINARY);

        let prefixed_err = encode_into_prefixed(&oversized, vec![0; 16], 8).unwrap_err();
        assert_eq!(prefixed_err.code, crate::error::codes::INVALID_BINARY);

        let valid = Metadata {
            action: "ok".into(),
            index: 1,
        };
        let offset_err = encode_into_prefixed(&valid, vec![1, 2, 3], 4).unwrap_err();
        assert_eq!(offset_err.code, crate::error::codes::INVALID_BINARY);
    }
}
