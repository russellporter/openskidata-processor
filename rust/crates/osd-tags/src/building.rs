//! Tags to the building of a lift station.
//!
//! The building is an OSM object of its own, so its station is found later, by position
//! (`osd_cluster::station_buildings`).

use crate::js_number;
use crate::status::Tags;
use openskidata_format::SourceType;
use openskidata_format::source::Source;
use openskidata_format::spot::LiftStationBuilding;

/// Values of `building` where nothing stands, any more or yet.
const NOT_BUILDINGS: [&str; 7] = [
    "no",
    "ruins",
    "construction",
    "proposed",
    "demolished",
    "razed",
    "collapsed",
];

/// Whether an area is itself tagged as a lift station.
pub fn is_station(tags: &Tags) -> bool {
    tags.get("aerialway").map(String::as_str) == Some("station")
}

/// The building an area describes, with no footprint yet: anything tagged `building`, and an
/// `aerialway=station` area whatever it is. `None` when it is neither, or not standing.
pub fn lift_station_building(
    tags: &Tags,
    osm_type: &str,
    osm_id: i64,
) -> Option<LiftStationBuilding> {
    let text = |key: &str| tags.get(key).filter(|v| !v.is_empty()).cloned();
    let building_type = text("building");
    match building_type.as_deref() {
        Some(value) if NOT_BUILDINGS.contains(&value) => return None,
        None if !is_station(tags) => return None,
        _ => {}
    }
    Some(LiftStationBuilding {
        sources: vec![Source {
            source_type: SourceType::Openstreetmap,
            id: format!("{osm_type}/{osm_id}"),
        }],
        building_type,
        material: text("building:material"),
        colour: text("building:colour"),
        roof_colour: text("roof:colour"),
        levels: text("building:levels")
            .map(|v| js_number::number(&v))
            .filter(|v| v.is_finite() && *v >= 0.0),
        footprint_in_square_meters: 0,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn building(pairs: &[(&str, &str)]) -> Option<LiftStationBuilding> {
        let tags = pairs
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect();
        lift_station_building(&tags, "way", 7)
    }

    #[test]
    fn reads_the_tags_as_mapped() {
        let b = building(&[
            ("building", "roof"),
            ("building:material", "wood"),
            ("building:colour", "white"),
            ("roof:colour", "#aa0000"),
            ("building:levels", "1.5"),
        ])
        .unwrap();
        assert_eq!(b.sources[0].id, "way/7");
        assert_eq!(b.building_type.as_deref(), Some("roof"));
        assert_eq!(b.material.as_deref(), Some("wood"));
        assert_eq!(b.colour.as_deref(), Some("white"));
        assert_eq!(b.roof_colour.as_deref(), Some("#aa0000"));
        assert_eq!(b.levels, Some(1.5));
    }

    #[test]
    fn unusable_levels_are_left_out() {
        for value in ["", "two", "-1", "1;2"] {
            let b = building(&[("building", "yes"), ("building:levels", value)]).unwrap();
            assert_eq!(b.levels, None, "{value}");
        }
    }

    #[test]
    fn a_station_area_counts_without_a_building_tag_but_not_as_a_ruin() {
        let b = building(&[("aerialway", "station")]).unwrap();
        assert_eq!(b.building_type, None);
        assert!(building(&[("aerialway", "station"), ("building", "no")]).is_none());
        assert!(building(&[("building", "ruins")]).is_none());
        assert!(building(&[("name", "Field")]).is_none());
    }
}
