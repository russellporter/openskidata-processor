//! Lift stations and their buildings, from OSM elements to the clustered output.

use openskidata_format::lift::LiftProperties;
use openskidata_format::spot::{LiftStationBuilding, SpotKind, SpotProperties};
use osd_cluster::engine::{ClusterOutput, cluster};
use osd_osm::element::{Feature, Geometry, OsmType, Position};
use osd_pipeline::format::{FormatInput, format_all_owned};

const BOTTOM: Position = [7.75, 46.02];
const TOP: Position = [7.76, 46.01];

fn feature(osm_type: OsmType, id: i64, geometry: Geometry, tags: &[(&str, &str)]) -> Feature {
    Feature {
        osm_type,
        id,
        tags: tags
            .iter()
            .map(|(k, v)| ((*k).to_owned(), (*v).to_owned()))
            .collect(),
        geometry,
    }
}

fn lift(id: i64, from: Position, to: Position, tags: &[(&str, &str)]) -> Feature {
    feature(OsmType::Way, id, Geometry::LineString(vec![from, to]), tags)
}

fn station(id: i64, at: Position, tags: &[(&str, &str)]) -> Feature {
    feature(OsmType::Node, id, Geometry::Point(at), tags)
}

/// A building of about 15 by 22 m around a point.
fn building(id: i64, [x, y]: Position, tags: &[(&str, &str)]) -> Feature {
    let d = 0.0001;
    let ring = vec![
        [x - d, y - d],
        [x + d, y - d],
        [x + d, y + d],
        [x - d, y + d],
        [x - d, y - d],
    ];
    feature(OsmType::Way, id, Geometry::Polygon(vec![ring]), tags)
}

fn run(lifts: Vec<Feature>, spots: Vec<Feature>, station_buildings: Vec<Feature>) -> ClusterOutput {
    let input = FormatInput {
        lifts,
        spots,
        station_buildings,
        ..FormatInput::default()
    };
    cluster(format_all_owned(input).unwrap().into_cluster_input()).unwrap()
}

/// The (source, name, building source) of each of a lift's stations.
fn stations(lift: &LiftProperties) -> Vec<(&str, Option<&str>, Option<&str>)> {
    lift.stations
        .iter()
        .map(|s| {
            let SpotKind::LiftStation { name, building, .. } = &s.properties.kind else {
                panic!("not a station");
            };
            (
                s.properties.base.sources[0].id.as_str(),
                name.as_deref(),
                building.as_ref().map(|b| b.sources[0].id.as_str()),
            )
        })
        .collect()
}

fn building_of(spot: &SpotProperties) -> &LiftStationBuilding {
    match &spot.kind {
        SpotKind::LiftStation {
            building: Some(b), ..
        } => b,
        other => panic!("no building: {other:?}"),
    }
}

const GONDOLA: [(&str, &str); 1] = [("aerialway", "gondola")];
const STATION: [(&str, &str); 2] = [("aerialway", "station"), ("name", "Tal")];
const BUILDING: [(&str, &str); 1] = [("building", "yes")];

#[test]
fn a_mapped_station_gets_the_building_around_it() {
    let output = run(
        vec![lift(
            1,
            BOTTOM,
            TOP,
            &[
                ("aerialway", "gondola"),
                ("operator", "Bergbahnen"),
                ("colour", "red"),
                ("start_date", "~1985"),
            ],
        )],
        vec![station(2, BOTTOM, &STATION)],
        vec![building(
            3,
            BOTTOM,
            &[
                ("building", "transportation"),
                ("building:material", "wood"),
                ("roof:colour", "#aa0000"),
            ],
        )],
    );
    let lift = &output.lifts[0].properties;
    assert_eq!(lift.operator.as_deref(), Some("Bergbahnen"));
    assert_eq!(lift.colour.as_deref(), Some("red"));
    assert_eq!(lift.start_date.as_deref(), Some("~1985"));
    assert_eq!(stations(lift), [("node/2", Some("Tal"), Some("way/3"))]);

    // The spot and the copy inside the lift say the same.
    assert_eq!(output.spots.len(), 1);
    let b = building_of(&output.spots[0].properties);
    assert_eq!(b, building_of(&lift.stations[0].properties));
    assert_eq!(b.building_type.as_deref(), Some("transportation"));
    assert_eq!(b.material.as_deref(), Some("wood"));
    assert_eq!(b.roof_colour.as_deref(), Some("#aa0000"));
    assert!((340..350).contains(&b.footprint_in_square_meters), "{b:?}");
}

#[test]
fn an_unmapped_station_is_created_only_where_there_is_a_building() {
    let output = run(
        vec![lift(1, BOTTOM, TOP, &GONDOLA)],
        Vec::new(),
        vec![building(3, TOP, &BUILDING)],
    );
    let lift = &output.lifts[0].properties;
    assert_eq!(stations(lift), [("way/1", None, Some("way/3"))]);
    assert_eq!(lift.stations[0].geometry.coordinates, TOP);
    assert_eq!(output.spots.len(), 1);
    let SpotKind::LiftStation { lift_id, .. } = &output.spots[0].properties.kind else {
        panic!("not a station");
    };
    assert_eq!(lift_id, &lift.id);
}

#[test]
fn a_mapped_station_is_not_created_again() {
    // Mapped 15 m before the end of the line, outside the building.
    let before = [TOP[0] - 0.000135, TOP[1] + 0.000135];
    let output = run(
        vec![lift(1, BOTTOM, TOP, &GONDOLA)],
        vec![station(2, before, &STATION)],
        vec![building(3, TOP, &BUILDING)],
    );
    assert_eq!(
        stations(&output.lifts[0].properties),
        [("node/2", Some("Tal"), Some("way/3"))]
    );
}

#[test]
fn lifts_sharing_a_building_each_get_a_station_in_it() {
    let beside = [BOTTOM[0] + 0.00005, BOTTOM[1]];
    let output = run(
        vec![
            lift(1, BOTTOM, TOP, &GONDOLA),
            lift(2, beside, [7.74, 46.01], &GONDOLA),
        ],
        vec![station(4, BOTTOM, &STATION)],
        vec![building(3, BOTTOM, &BUILDING)],
    );
    assert_eq!(output.spots.len(), 2);
    for lift in &output.lifts {
        let stations = stations(&lift.properties);
        assert_eq!(stations.len(), 1);
        assert_eq!(stations[0].2, Some("way/3"));
    }
}

#[test]
fn closed_lifts_and_railways_get_no_created_stations() {
    for tags in [
        &[("disused:aerialway", "gondola")][..],
        &[("railway", "rail")][..],
    ] {
        let output = run(
            vec![lift(1, BOTTOM, TOP, tags)],
            Vec::new(),
            vec![building(3, TOP, &BUILDING)],
        );
        assert_eq!(output.lifts.len(), 1, "{tags:?}");
        assert!(output.spots.is_empty(), "{tags:?}");
    }
}

#[test]
fn a_station_mapped_as_a_building_is_its_own_without_the_extra_input() {
    let output = run(
        vec![lift(1, BOTTOM, TOP, &GONDOLA)],
        vec![building(
            5,
            BOTTOM,
            &[("aerialway", "station"), ("building", "roof")],
        )],
        Vec::new(),
    );
    assert_eq!(
        stations(&output.lifts[0].properties),
        [("way/5", None, Some("way/5"))]
    );
}
