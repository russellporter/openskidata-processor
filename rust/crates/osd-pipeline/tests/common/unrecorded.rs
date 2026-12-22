//! Fields added after the expected output was recorded.

#![allow(dead_code)]

use serde_json::Value;

/// `feature` without them. `station_buildings.rs` and the `osd-tags` tests cover them.
pub fn without_unrecorded_fields(mut feature: Value) -> Value {
    let Some(properties) = feature.get_mut("properties").and_then(Value::as_object_mut) else {
        return feature;
    };
    if properties.get("type").is_some_and(|t| t == "lift") {
        for key in ["operator", "colour", "startDate"] {
            assert!(properties.remove(key).is_some(), "a lift has {key}");
        }
    }
    if properties.contains_key("liftType") {
        if let Some(stations) = properties.get_mut("stations").and_then(Value::as_array_mut) {
            for station in stations {
                *station = without_unrecorded_fields(station.take());
            }
        }
    } else if properties.contains_key("building") {
        for key in ["operator", "building"] {
            properties.remove(key);
        }
    }
    feature
}

/// Intentional divergence from the recorded upstream scenes: empty and non-HTTP(S) websites
/// are now dropped by the URL scheme allowlist in `osd-tags`.
pub fn without_empty_websites(mut feature: Value) -> Value {
    if let Some(websites) = feature
        .get_mut("properties")
        .and_then(|p| p.get_mut("websites"))
        .and_then(Value::as_array_mut)
    {
        websites.retain(|w| w.as_str() != Some(""));
    }
    feature
}

/// Strips leading spaces caused by empty-string website entries (which sorted first before
/// joining with `" "`) in the `websites` column of a recorded upstream CSV.
pub fn csv_without_empty_websites(csv: &str) -> String {
    let Some((header, rest)) = csv.split_once('\n') else {
        return csv.to_owned();
    };
    let Some(websites_col) = header.split(',').position(|col| col == "websites") else {
        return csv.to_owned();
    };

    let mut out = String::with_capacity(csv.len());
    out.push_str(header);
    out.push('\n');

    let bytes = rest.as_bytes();
    let mut i = 0;
    let mut col = 0;
    let mut in_quotes = false;
    let mut field_start = 0;

    let flush_field = |out: &mut String, field: &str, col: usize| {
        if col == websites_col {
            if let Some(inner) = field.strip_prefix('"').and_then(|s| s.strip_suffix('"')) {
                out.push('"');
                out.push_str(inner.trim_start_matches(' '));
                out.push('"');
            } else {
                out.push_str(field.trim_start_matches(' '));
            }
        } else {
            out.push_str(field);
        }
    };

    while i < bytes.len() {
        match bytes[i] {
            b'"' => {
                if in_quotes && bytes.get(i + 1) == Some(&b'"') {
                    i += 2;
                    continue;
                }
                in_quotes = !in_quotes;
                i += 1;
            }
            b',' if !in_quotes => {
                flush_field(&mut out, &rest[field_start..i], col);
                out.push(',');
                col += 1;
                i += 1;
                field_start = i;
            }
            b'\n' if !in_quotes => {
                flush_field(&mut out, &rest[field_start..i], col);
                out.push('\n');
                col = 0;
                i += 1;
                field_start = i;
            }
            _ => i += 1,
        }
    }
    if field_start < bytes.len() {
        flush_field(&mut out, &rest[field_start..], col);
    }
    out
}
