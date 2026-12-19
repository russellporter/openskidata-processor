//! Finding the building a lift station is in.
//!
//! OSM has no link between a lift, its station and the building around them, so the building
//! is found by position: from where the station is mapped, and from where the lift ends.

use crate::spatial;
use openskidata_format::spot::LiftStationBuilding;
use osd_osm::element::{Geometry, Position};
use rstar::{AABB, RTree, RTreeObject};
use std::cmp::Ordering;

/// How far short of a building a lift may stop and still count as ending in it.
///
/// The closest building to a chairlift's end is station-sized when it is within 2 m (median
/// 80 m2, against 150 m2 for those the line ends inside). Between 2 and 10 m it is mostly the
/// operator's hut beside an open station (median about 30 m2).
const NEAR_M: f64 = 2.0;

#[derive(Debug, Clone)]
pub struct StationBuildingIn {
    pub geometry: Geometry,
    pub properties: LiftStationBuilding,
    /// Whether it is tagged `aerialway=station` itself.
    pub is_station: bool,
}

struct Entry {
    index: usize,
    envelope: AABB<[f64; 2]>,
}

impl RTreeObject for Entry {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        self.envelope
    }
}

pub struct StationBuildings {
    buildings: Vec<StationBuildingIn>,
    tree: RTree<Entry>,
}

fn aabb(b: spatial::BBox) -> AABB<[f64; 2]> {
    AABB::from_corners([b[0], b[1]], [b[2], b[3]])
}

impl StationBuildings {
    pub fn new(buildings: Vec<StationBuildingIn>) -> Self {
        let entries = buildings
            .iter()
            .enumerate()
            .map(|(index, b)| Entry {
                index,
                envelope: aabb(spatial::bbox(&b.geometry)),
            })
            .collect();
        StationBuildings {
            buildings,
            tree: RTree::bulk_load(entries),
        }
    }

    /// The building of a station: `mapped` is where OSM has the station and its source id, if
    /// it has one, and `lift_end` the end of the lift it is at, if it is at one.
    ///
    /// A building around either point wins over one the lift stops just short of.
    pub fn find(
        &self,
        mapped: Option<(Position, &str)>,
        lift_end: Option<Position>,
    ) -> Option<&LiftStationBuilding> {
        let mut around: Vec<usize> = Vec::new();
        let mut near: Vec<(f64, usize)> = Vec::new();
        for point in mapped.map(|(p, _)| p).into_iter().chain(lift_end) {
            let point = Geometry::Point(point);
            let envelope = aabb(spatial::expand(spatial::bbox(&point), NEAR_M));
            for entry in self.tree.locate_in_envelope_intersecting(envelope) {
                let distance = spatial::distance_m(&point, &self.buildings[entry.index].geometry);
                if distance == 0.0 {
                    around.push(entry.index);
                } else if distance <= NEAR_M {
                    near.push((distance, entry.index));
                }
            }
        }
        let own = mapped.map(|(_, id)| id);
        around
            .into_iter()
            .min_by(|&a, &b| self.preference(a, b, own))
            .or_else(|| {
                near.into_iter()
                    .min_by(|a, b| {
                        a.0.total_cmp(&b.0)
                            .then_with(|| self.preference(a.1, b.1, own))
                    })
                    .map(|(_, index)| index)
            })
            .map(|index| &self.buildings[index].properties)
    }

    /// Orders overlapping buildings, best first: a building before a bare station area, then
    /// the station's own outline, then any tagged as a station, then the smallest.
    fn preference(&self, a: usize, b: usize, own: Option<&str>) -> Ordering {
        let rank = |index: usize| {
            let b = &self.buildings[index];
            let id = b.properties.sources.first().map(|s| s.id.as_str());
            (
                b.properties.building_type.is_none(),
                own.is_none() || id != own,
                !b.is_station,
                b.properties.footprint_in_square_meters,
                id,
            )
        };
        rank(a).cmp(&rank(b))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openskidata_format::SourceType;
    use openskidata_format::source::Source;

    const AT: Position = [7.75, 46.02];
    /// Degrees of latitude per metre.
    const M: f64 = 1.0 / 111_195.0;

    /// A square with its lower edge `north_m` metres north of `AT`.
    fn building(id: &str, kind: Option<&str>, north_m: f64, size: f64) -> StationBuildingIn {
        let (w, s) = (AT[0] - size / 2.0, AT[1] + north_m * M);
        let geometry = Geometry::Polygon(vec![vec![
            [w, s],
            [w + size, s],
            [w + size, s + size],
            [w, s + size],
            [w, s],
        ]]);
        StationBuildingIn {
            properties: LiftStationBuilding {
                sources: vec![Source {
                    source_type: SourceType::Openstreetmap,
                    id: id.to_owned(),
                }],
                building_type: kind.map(str::to_owned),
                material: None,
                colour: None,
                roof_colour: None,
                levels: None,
                footprint_in_square_meters: spatial::area_m2(&geometry).round() as u32,
            },
            geometry,
            is_station: id.starts_with("station"),
        }
    }

    fn find(buildings: &[StationBuildingIn], mapped: Option<(Position, &str)>) -> Option<String> {
        StationBuildings::new(buildings.to_vec())
            .find(mapped, Some(AT))
            .map(|b| b.sources[0].id.clone())
    }

    #[test]
    fn the_smallest_building_around_the_end_wins() {
        let small = building("small", Some("yes"), -5.0, 0.0002);
        let roof = building("roof", Some("roof"), -10.0, 0.0004);
        assert_eq!(find(&[roof, small], None).as_deref(), Some("small"));
    }

    #[test]
    fn a_station_building_wins_but_a_bare_station_area_gives_way() {
        let small = building("small", Some("yes"), -5.0, 0.0002);
        let station = building("station", Some("yes"), -10.0, 0.0004);
        assert_eq!(
            find(&[small.clone(), station], None).as_deref(),
            Some("station")
        );
        let area = building("station", None, -5.0, 0.0001);
        assert_eq!(find(&[small, area.clone()], None).as_deref(), Some("small"));
        assert_eq!(find(&[area], None).as_deref(), Some("station"));
    }

    #[test]
    fn a_lift_may_stop_just_short_of_its_building_but_not_at_a_hut_nearby() {
        let at = |m| [building("b", Some("yes"), m, 0.0002)];
        assert_eq!(find(&at(1.5), None).as_deref(), Some("b"));
        assert_eq!(find(&at(5.0), None), None);
    }

    #[test]
    fn a_building_around_the_mapped_station_counts_where_the_lift_stops_short() {
        let hall = [building("hall", Some("yes"), 5.0, 0.0002)];
        let inside = [AT[0], AT[1] + 7.0 * M];
        assert_eq!(
            find(&hall, Some((inside, "node/1"))).as_deref(),
            Some("hall")
        );
    }

    #[test]
    fn stations_away_from_any_building_have_none() {
        assert!(
            StationBuildings::new(Vec::new())
                .find(None, Some(AT))
                .is_none()
        );
        assert!(
            StationBuildings::new(vec![building("b", Some("yes"), -5.0, 0.0002)])
                .find(None, None)
                .is_none()
        );
    }
}
