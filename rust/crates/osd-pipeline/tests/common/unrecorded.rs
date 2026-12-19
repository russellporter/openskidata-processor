//! Fields added after the expected output was recorded.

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
