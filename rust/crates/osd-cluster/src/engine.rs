//! The clustering stage: assigning runs, lifts and spots to ski areas, merging Skimap.org
//! ski areas into OpenStreetMap ones, generating ski areas for what is left over, and
//! describing each ski area from its members.
//!
//! Replaces `SkiAreaClusteringService` and the PostGIS database behind it. Where upstream
//! runs a SQL query, a method here applies the same conditions to the in-memory objects, and
//! says which query it stands for.
//!
//! # Order is behaviour
//!
//! Membership depends on the order objects are visited in: a traversal narrows the set of
//! activities along each path and a ski area *consumes* the objects it reaches, so who gets
//! an object depends on who asks first. Upstream pins this with `ORDER BY key` on every
//! query, and so does this: all iteration is over keys in byte order, and the traversal
//! visits children in key order with one visited set per seed.

use crate::spatial::{self, BBox};
use crate::station_buildings::{StationBuildingIn, StationBuildings};
use crate::stats;
use crate::turf;
use anyhow::{Result, bail};
use openskidata_format::LiftStationPosition;
use openskidata_format::lift::LiftProperties;
use openskidata_format::place::Place;
use openskidata_format::run::RunProperties;
use openskidata_format::ski_area::{
    SkiAreaGeometry, SkiAreaProperties, SkiAreaSummaryFeature, SkiAreaSummaryProperties,
};
use openskidata_format::source::Source;
use openskidata_format::spot::{
    FeatureTag, LiftStationBuilding, LiftStationSpotFeature, PointTag, SpotBaseProperties,
    SpotGeometry, SpotKind, SpotProperties,
};
use openskidata_format::viewport_hint::{ViewportHint, compute_viewport_hint};
use openskidata_format::{
    FeatureType, LiftType, RunDifficulty, RunGrooming, RunUse, SkiAreaActivity, SourceType, Status,
};
use osd_enrich::elevation::{ElevationLoader, geometry_elevations};
use osd_enrich::geocode::{Geocoder, extract_points_along_geometry, geocode_geometry};
use osd_enrich::places::{sort_places, unique_places};
use osd_osm::element::{Geometry, Position};
use osd_store::feature_id::feature_id;
use rstar::{AABB, RTree, RTreeObject};
use sha1::{Digest, Sha1};
use std::collections::{BTreeMap, HashMap, HashSet};

const MAX_DISTANCE_KM: f64 = 0.5;
/// A station this close to the end of its lift is that end's station.
const STATION_AT_END_KM: f64 = 0.03;
const MAX_SKI_AREA_MERGE_DISTANCE_KM: f64 = 0.25;

const ALL_ACTIVITIES: [SkiAreaActivity; 2] = [SkiAreaActivity::Downhill, SkiAreaActivity::Nordic];

fn is_ski_area_activity(activity: SkiAreaActivity) -> bool {
    ALL_ACTIVITIES.contains(&activity)
}

// --------------------------------------------------------------------------------------
// Input and output
// --------------------------------------------------------------------------------------

#[derive(Debug, Clone)]
pub struct SkiAreaIn {
    pub geometry: Geometry,
    pub properties: SkiAreaProperties,
}

#[derive(Debug, Clone)]
pub struct RunIn {
    pub geometry: Geometry,
    /// The elevation of each coordinate, in the order of the geometry's flattened positions,
    /// if the elevation stage found them.
    pub elevations: Option<Vec<f64>>,
    pub properties: RunProperties,
    pub site_ski_areas: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct LiftIn {
    pub geometry: Geometry,
    /// The elevation of each coordinate, in the order of the geometry's flattened positions,
    /// if the elevation stage found them.
    pub elevations: Option<Vec<f64>>,
    pub properties: LiftProperties,
    pub site_ski_areas: Vec<String>,
}

#[derive(Debug, Clone)]
pub struct SpotIn {
    pub geometry: Geometry,
    /// The elevation of each coordinate, in the order of the geometry's flattened positions,
    /// if the elevation stage found them.
    pub elevations: Option<Vec<f64>>,
    pub properties: SpotProperties,
    pub site_ski_areas: Vec<String>,
}

#[derive(Debug, Default)]
pub struct ClusterInput {
    pub ski_areas: Vec<SkiAreaIn>,
    pub lifts: Vec<LiftIn>,
    pub runs: Vec<RunIn>,
    pub spots: Vec<SpotIn>,
    pub station_buildings: Vec<StationBuildingIn>,
}

#[derive(Debug, Clone, PartialEq)]
pub struct Feature<P> {
    pub geometry: Geometry,
    /// The elevation of each coordinate of the geometry, in the order of its flattened positions,
    /// where it has any.
    pub elevations: Option<Vec<f64>>,
    pub properties: P,
}

#[derive(Debug, Default)]
pub struct ClusterOutput {
    pub ski_areas: Vec<Feature<SkiAreaProperties>>,
    pub runs: Vec<Feature<RunProperties>>,
    pub lifts: Vec<Feature<LiftProperties>>,
    pub spots: Vec<Feature<SpotProperties>>,
}

// --------------------------------------------------------------------------------------
// Object model
// --------------------------------------------------------------------------------------

enum Payload {
    Run {
        properties: RunProperties,
        difficulty: Option<RunDifficulty>,
        snowmaking: Option<bool>,
        snowfarming: Option<bool>,
    },
    Lift {
        properties: LiftProperties,
        lift_type: LiftType,
        station_ids: Vec<String>,
    },
    Spot {
        properties: SpotProperties,
    },
    SkiArea {
        properties: SkiAreaProperties,
        source: SourceType,
        is_polygon: bool,
    },
}

struct Obj {
    key: String,
    alive: bool,
    geometry: Geometry,
    /// The elevation of each coordinate of `geometry`, if known (see [`Feature::elevations`]).
    elevations: Option<Vec<f64>>,
    /// Ids of the ski areas this object belongs to.
    ski_areas: Vec<String>,
    /// Kept as a list, not a set: a run with two uses that map to the same activity counts
    /// twice in the statistics, as upstream's does.
    activities: Vec<SkiAreaActivity>,
    is_in_ski_area_polygon: bool,
    is_in_ski_area_site: bool,
    only_in_ski_area_polygon: bool,
    is_partial_ski_area_match: bool,
    site_ski_areas: Vec<String>,
    is_basis_for_new_ski_area: bool,
    payload: Payload,
}

impl Obj {
    fn kind(&self) -> FeatureType {
        match self.payload {
            Payload::Run { .. } => FeatureType::Run,
            Payload::Lift { .. } => FeatureType::Lift,
            Payload::Spot { .. } => FeatureType::Spot,
            Payload::SkiArea { .. } => FeatureType::SkiArea,
        }
    }

    fn is_ski_area(&self) -> bool {
        matches!(self.payload, Payload::SkiArea { .. })
    }

    fn source(&self) -> Option<SourceType> {
        match &self.payload {
            Payload::SkiArea { source, .. } => Some(*source),
            _ => None,
        }
    }

    fn is_non_operating_lift(&self) -> bool {
        match &self.payload {
            Payload::Lift { properties, .. } => properties.status != Status::Operating,
            _ => false,
        }
    }

    fn is_only_in_ski_area_polygon_run(&self) -> bool {
        self.kind() == FeatureType::Run && self.only_in_ski_area_polygon
    }

    fn ski_area_properties(&self) -> &SkiAreaProperties {
        match &self.payload {
            Payload::SkiArea { properties, .. } => properties,
            _ => panic!("not a ski area"),
        }
    }
}

#[derive(PartialEq)]
struct IndexEntry {
    index: usize,
    envelope: AABB<[f64; 2]>,
}

impl RTreeObject for IndexEntry {
    type Envelope = AABB<[f64; 2]>;
    fn envelope(&self) -> Self::Envelope {
        self.envelope
    }
}

fn aabb(b: BBox) -> AABB<[f64; 2]> {
    AABB::from_corners([b[0], b[1]], [b[2], b[3]])
}

#[derive(Clone, Copy, PartialEq, Eq)]
enum SearchType {
    Intersects,
    Contains,
}

/// A search, as `SearchContext` in upstream. The visited set is separate because upstream
/// shares one array between a traversal's contexts.
#[derive(Clone)]
struct Context {
    id: String,
    activities: Vec<SkiAreaActivity>,
    search_type: SearchType,
    search_polygon: Option<Geometry>,
    is_fixed_search_area: bool,
    exclude_assigned: bool,
    exclude_partial_ski_area_matches: bool,
    buffer_km: Option<f64>,
}

pub struct Engine {
    objects: Vec<Obj>,
    by_key: BTreeMap<String, usize>,
    /// Ski area id -> the objects that list it, so a ski area's members are found without a
    /// scan of every object. May hold an object that has since left (see `members_of`).
    members: HashMap<String, Vec<usize>>,
    tree: RTree<IndexEntry>,
    /// The ski areas by their bounding boxes, kept current as they are inserted and as their
    /// geometries change (see `reindex_ski_area`).
    ski_area_tree: RTree<IndexEntry>,
    /// The box each ski area has in `ski_area_tree`, to take it out again.
    ski_area_envelopes: HashMap<usize, AABB<[f64; 2]>>,
    station_buildings: StationBuildings,
}

// --------------------------------------------------------------------------------------
// Loading (prepareSkiArea, prepareLift, prepareRun, prepareSpot)
// --------------------------------------------------------------------------------------

fn run_activities(
    properties: &RunProperties,
    is_unpatrolled_backcountry: bool,
    only_in_ski_area_polygon: bool,
) -> Vec<SkiAreaActivity> {
    if is_unpatrolled_backcountry && !only_in_ski_area_polygon {
        return Vec::new();
    }
    properties
        .uses
        .iter()
        .flat_map(|use_| match use_ {
            RunUse::Downhill | RunUse::SnowPark => vec![SkiAreaActivity::Downhill],
            RunUse::Nordic => vec![SkiAreaActivity::Nordic],
            _ => Vec::new(),
        })
        .collect()
}

fn spot_activities(kind: &SpotKind) -> Vec<SkiAreaActivity> {
    match kind {
        SpotKind::LiftStation { .. } | SpotKind::Halfpipe {} => vec![SkiAreaActivity::Downhill],
        SpotKind::Crossing { .. }
        | SpotKind::AvalancheTransceiverTraining {}
        | SpotKind::AvalancheTransceiverCheckpoint {} => {
            vec![SkiAreaActivity::Downhill, SkiAreaActivity::Nordic]
        }
    }
}

impl Engine {
    pub fn load(input: ClusterInput) -> Engine {
        let mut engine = Engine {
            objects: Vec::new(),
            by_key: BTreeMap::new(),
            members: HashMap::new(),
            tree: RTree::new(),
            ski_area_tree: RTree::new(),
            ski_area_envelopes: HashMap::new(),
            station_buildings: StationBuildings::new(input.station_buildings),
        };

        for area in input.ski_areas {
            // Only ski areas with exactly one source can be clustered; others are skipped
            // with a log line upstream.
            if area.properties.sources.len() != 1 {
                continue;
            }
            let source = area.properties.sources[0].source_type;
            let is_polygon = matches!(
                area.geometry,
                Geometry::Polygon(_) | Geometry::MultiPolygon(_)
            );
            engine.insert(Obj {
                key: area.properties.summary.id.clone(),
                alive: true,
                geometry: area.geometry,
                elevations: None,
                ski_areas: Vec::new(),
                activities: area.properties.summary.activities.clone(),
                is_in_ski_area_polygon: false,
                is_in_ski_area_site: false,
                only_in_ski_area_polygon: false,
                is_partial_ski_area_match: false,
                site_ski_areas: Vec::new(),
                is_basis_for_new_ski_area: false,
                payload: Payload::SkiArea {
                    properties: area.properties,
                    source,
                    is_polygon,
                },
            });
        }

        for lift in input.lifts {
            let mut properties = lift.properties;
            properties.ski_areas = Vec::new();
            properties.stations = Vec::new();
            properties.places = Vec::new();
            engine.insert(Obj {
                key: properties.id.clone(),
                alive: true,
                geometry: lift.geometry,
                elevations: lift.elevations,
                ski_areas: lift.site_ski_areas.clone(),
                // Lift activities are the association key during clustering, not the ski
                // area's classification; a lift never grants "downhill" to its ski area.
                activities: vec![SkiAreaActivity::Downhill],
                is_in_ski_area_polygon: false,
                is_in_ski_area_site: !lift.site_ski_areas.is_empty(),
                only_in_ski_area_polygon: false,
                is_partial_ski_area_match: false,
                site_ski_areas: lift.site_ski_areas,
                is_basis_for_new_ski_area: false,
                payload: Payload::Lift {
                    lift_type: properties.lift_type,
                    properties,
                    station_ids: Vec::new(),
                },
            });
        }

        for run in input.runs {
            let is_in_site = !run.site_ski_areas.is_empty();
            let is_unpatrolled_backcountry = !is_in_site
                && run.properties.grooming == Some(RunGrooming::Backcountry)
                && run.properties.patrolled != Some(true);
            let only_in_ski_area_polygon =
                is_unpatrolled_backcountry && run.properties.patrolled != Some(false);
            let activities = run_activities(
                &run.properties,
                is_unpatrolled_backcountry,
                only_in_ski_area_polygon,
            );
            let properties = run.properties;
            let is_basis = (properties.uses.contains(&RunUse::Downhill)
                || properties.uses.contains(&RunUse::Nordic))
                && activities.iter().any(|a| is_ski_area_activity(*a))
                && run.site_ski_areas.is_empty()
                && !only_in_ski_area_polygon;
            let mut stored = properties.clone();
            stored.ski_areas = Vec::new();
            stored.places = Vec::new();
            engine.insert(Obj {
                key: properties.id.clone(),
                alive: true,
                geometry: run.geometry,
                elevations: run.elevations,
                ski_areas: run.site_ski_areas.clone(),
                activities,
                is_in_ski_area_polygon: false,
                is_in_ski_area_site: is_in_site,
                only_in_ski_area_polygon,
                is_partial_ski_area_match: false,
                site_ski_areas: run.site_ski_areas,
                is_basis_for_new_ski_area: is_basis,
                payload: Payload::Run {
                    difficulty: properties.difficulty,
                    snowmaking: properties.snowmaking,
                    snowfarming: properties.snowfarming,
                    properties: stored,
                },
            });
        }

        for spot in input.spots {
            let activities = spot_activities(&spot.properties.kind);
            engine.insert(Obj {
                key: spot.properties.base.id.clone(),
                alive: true,
                geometry: spot.geometry,
                elevations: spot.elevations,
                ski_areas: spot.site_ski_areas.clone(),
                activities,
                is_in_ski_area_polygon: false,
                is_in_ski_area_site: !spot.site_ski_areas.is_empty(),
                only_in_ski_area_polygon: false,
                is_partial_ski_area_match: false,
                site_ski_areas: spot.site_ski_areas,
                is_basis_for_new_ski_area: false,
                payload: Payload::Spot {
                    properties: spot.properties,
                },
            });
        }

        engine.rebuild_index();
        engine
    }

    /// Upstream upserts by key, so a later object with the same key replaces the earlier.
    fn insert(&mut self, object: Obj) {
        let index = match self.by_key.get(&object.key) {
            Some(&existing) => existing,
            None => {
                self.by_key.insert(object.key.clone(), self.objects.len());
                self.objects.len()
            }
        };
        if !object.is_ski_area() {
            for ski_area in &object.ski_areas {
                self.members
                    .entry(ski_area.clone())
                    .or_default()
                    .push(index);
            }
        }
        if index == self.objects.len() {
            self.objects.push(object);
        } else {
            self.objects[index] = object;
        }
    }

    fn rebuild_index(&mut self) {
        let entries = self
            .objects
            .iter()
            .enumerate()
            .filter(|(_, o)| o.alive && !o.is_ski_area())
            .map(|(index, o)| IndexEntry {
                index,
                envelope: aabb(spatial::bbox(&o.geometry)),
            })
            .collect();
        self.tree = RTree::bulk_load(entries);

        // Ski areas still at the placeholder position are never candidates (see
        // `find_nearby_ski_areas`), so they are left out: there can be a hundred thousand of them
        // at one point, and an R-tree cannot remove one of many identical entries quickly.
        let ski_areas: Vec<IndexEntry> = self
            .objects
            .iter()
            .enumerate()
            .filter(|(_, o)| o.alive && o.is_ski_area() && !is_placeholder(&o.geometry))
            .map(|(index, o)| IndexEntry {
                index,
                envelope: aabb(spatial::bbox(&o.geometry)),
            })
            .collect();
        self.ski_area_envelopes = ski_areas
            .iter()
            .map(|entry| (entry.index, entry.envelope))
            .collect();
        self.ski_area_tree = RTree::bulk_load(ski_areas);
    }

    /// Brings a ski area's entry in the spatial index in line with its geometry; call after the
    /// geometry changes or the ski area is inserted.
    fn reindex_ski_area(&mut self, index: usize) {
        if let Some(envelope) = self.ski_area_envelopes.remove(&index) {
            self.ski_area_tree.remove(&IndexEntry { index, envelope });
        }
        if is_placeholder(&self.objects[index].geometry) {
            return;
        }
        let envelope = aabb(spatial::bbox(&self.objects[index].geometry));
        self.ski_area_tree.insert(IndexEntry { index, envelope });
        self.ski_area_envelopes.insert(index, envelope);
    }

    // ----------------------------------------------------------------------------------
    // Queries
    // ----------------------------------------------------------------------------------

    /// Indexes of live ski areas matching the filters, in key order (`getSkiAreas`).
    fn ski_areas(&self, only_polygons: bool, source: Option<SourceType>) -> Vec<usize> {
        self.by_key
            .values()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive
                    && match &o.payload {
                        Payload::SkiArea {
                            source: s,
                            is_polygon,
                            ..
                        } => (!only_polygons || *is_polygon) && source.is_none_or(|w| w == *s),
                        _ => false,
                    }
            })
            .collect()
    }

    /// Member objects of a ski area, in key order (`getObjectsForSkiArea`).
    fn members_of(&self, ski_area_id: &str) -> Vec<usize> {
        let Some(candidates) = self.members.get(ski_area_id) else {
            return Vec::new();
        };
        // The index may hold an object twice, or one that no longer lists the ski area (it was
        // replaced by another with the same key), so each is checked; upstream returns them in
        // key order.
        let mut found: Vec<usize> = candidates
            .iter()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive && !o.is_ski_area() && o.ski_areas.iter().any(|s| s == ski_area_id)
            })
            .collect();
        found.sort_by(|&a, &b| self.objects[a].key.cmp(&self.objects[b].key));
        found.dedup();
        found
    }

    /// Cheap O(1) non-spatial filters for `find_nearby`, evaluated before any geometric predicate.
    fn matches_non_spatial_filters(
        &self,
        index: usize,
        ctx: &Context,
        visited: &HashSet<usize>,
    ) -> bool {
        let o = &self.objects[index];
        if !o.alive || o.is_ski_area() || visited.contains(&index) {
            return false;
        }
        if !ctx.activities.is_empty() && !ctx.activities.iter().any(|a| o.activities.contains(a)) {
            return false;
        }
        if (ctx.search_type != SearchType::Contains || ctx.buffer_km.is_some())
            && o.only_in_ski_area_polygon
        {
            return false;
        }
        if o.ski_areas.contains(&ctx.id) {
            return false;
        }
        if ctx.exclude_assigned && !o.ski_areas.is_empty() {
            return false;
        }
        if ctx.exclude_partial_ski_area_matches && o.is_partial_ski_area_match {
            return false;
        }
        true
    }

    /// `findNearbyObjects`: objects matching a search, in key order, with the visited set
    /// updated. `sources` is the query geometry; several sources stand for their union.
    fn find_nearby(
        &self,
        sources: &[&Geometry],
        ctx: &Context,
        visited: &mut HashSet<usize>,
    ) -> Vec<usize> {
        let buffer_m = ctx.buffer_km.map(|km| km * 1000.0).unwrap_or(0.0);
        let dedup = sources.len() > 1;
        let mut matched: HashSet<usize> = HashSet::new();
        let mut found: Vec<usize> = Vec::new();

        for &source in sources {
            let envelope = aabb(spatial::expand(spatial::bbox(source), buffer_m));
            let mut prepared: Option<spatial::PreparedGeometry> = None;
            for entry in self.tree.locate_in_envelope_intersecting(envelope) {
                let i = entry.index;
                if dedup && matched.contains(&i) {
                    continue;
                }
                if !self.matches_non_spatial_filters(i, ctx, visited) {
                    continue;
                }
                let o = &self.objects[i];
                let spatial_match = match (ctx.search_type, ctx.buffer_km) {
                    (SearchType::Intersects, Some(_)) => {
                        #[cfg(test)]
                        test_counters::record_within_m();
                        spatial::within_m(&o.geometry, source, buffer_m)
                    }
                    (SearchType::Contains, None) => {
                        let p = prepared.get_or_insert_with(|| {
                            #[cfg(test)]
                            test_counters::record_prepare_source();
                            spatial::PreparedGeometry::new(source)
                        });
                        #[cfg(test)]
                        test_counters::record_covered_by();
                        p.covered_by(&o.geometry)
                    }
                    (SearchType::Intersects, None) => {
                        let p = prepared.get_or_insert_with(|| {
                            #[cfg(test)]
                            test_counters::record_prepare_source();
                            spatial::PreparedGeometry::new(source)
                        });
                        #[cfg(test)]
                        test_counters::record_intersects();
                        p.intersects(&o.geometry)
                    }
                    (SearchType::Contains, Some(_)) => {
                        unreachable!("a buffered containment search is never issued")
                    }
                };
                if spatial_match {
                    if dedup {
                        matched.insert(i);
                    }
                    found.push(i);
                }
            }
        }
        found.sort_by(|&a, &b| self.objects[a].key.cmp(&self.objects[b].key));
        visited.extend(found.iter().copied());
        found
    }

    /// `findNearbySkiAreas`: ski areas of a source that cover, are covered by, or lie within
    /// `km` of a geometry. Ski areas still holding the placeholder position are excluded.
    fn find_nearby_ski_areas(
        &self,
        geometry: &Geometry,
        source: SourceType,
        km: f64,
    ) -> Vec<usize> {
        // Candidates from the index by bounding box (a ski area that covers, is covered by, or is
        // within `km` of the geometry has a box that meets the geometry's, widened by `km`); then
        // the exact test.
        let envelope = aabb(spatial::expand(spatial::bbox(geometry), km * 1000.0));
        let mut found: Vec<usize> = self
            .ski_area_tree
            .locate_in_envelope_intersecting(envelope)
            .map(|entry| entry.index)
            .filter(|&i| {
                let o = &self.objects[i];
                let Payload::SkiArea { source: s, .. } = &o.payload else {
                    return false;
                };
                if !o.alive || *s != source || is_placeholder(&o.geometry) {
                    return false;
                }
                spatial::covers(&o.geometry, geometry)
                    || spatial::covers(geometry, &o.geometry)
                    || spatial::within_m(&o.geometry, geometry, km * 1000.0)
            })
            .collect();
        found.sort_by(|&a, &b| self.objects[a].key.cmp(&self.objects[b].key));
        found
    }

    /// The geometries a ski area searches from (`getObjectDerivedSkiAreaGeometry`): its
    /// members, or its own geometry when it has none. A union's distance to anything is the
    /// minimum over its parts, so the parts stand in for the union.
    fn derived_sources(&self, ski_area: usize) -> Vec<&Geometry> {
        let members: Vec<&Geometry> = self
            .members_of(&self.objects[ski_area].key)
            .into_iter()
            .filter_map(|m| {
                let o = &self.objects[m];
                (!o.only_in_ski_area_polygon && !o.is_partial_ski_area_match).then_some(&o.geometry)
            })
            .collect();
        if members.is_empty() {
            vec![&self.objects[ski_area].geometry]
        } else {
            members
        }
    }

    // ----------------------------------------------------------------------------------
    // The traversal (visitObject, visitPolygonGeometry, processFoundObjects)
    // ----------------------------------------------------------------------------------

    fn visit_object(
        &self,
        ctx: &Context,
        object: usize,
        visited: &mut HashSet<usize>,
    ) -> Vec<usize> {
        let o = &self.objects[object];
        let mut found = vec![object];

        let filtered: Vec<SkiAreaActivity> = ctx
            .activities
            .iter()
            .copied()
            .filter(|a| o.activities.contains(a))
            .collect();
        let object_ctx = Context {
            search_polygon: if ctx.is_fixed_search_area {
                ctx.search_polygon.clone()
            } else {
                None
            },
            activities: if filtered.is_empty() {
                ctx.activities.clone()
            } else {
                filtered
            },
            ..ctx.clone()
        };

        if let Some(area) = &ctx.search_polygon {
            let objects = self.find_nearby(&[area], &object_ctx, visited);
            found.extend(self.process_found(&object_ctx, objects, visited));
        } else {
            let buffered = Context {
                buffer_km: Some(MAX_DISTANCE_KM),
                exclude_partial_ski_area_matches: true,
                ..object_ctx.clone()
            };
            let nearby = if o.is_ski_area() {
                let sources = self.derived_sources(object);
                self.find_nearby(&sources, &buffered, visited)
            } else {
                self.find_nearby(&[&o.geometry], &buffered, visited)
            };
            found.extend(self.process_found(&object_ctx, nearby, visited));
        }
        found
    }

    fn process_found(
        &self,
        ctx: &Context,
        objects: Vec<usize>,
        visited: &mut HashSet<usize>,
    ) -> Vec<usize> {
        if ctx.is_fixed_search_area {
            return objects;
        }
        let mut found = Vec::new();
        for object in objects {
            // Non-operating lifts join the ski area, but the search does not continue from
            // them. Otherwise e.g. a proposed interconnect lift would pull a neighbouring
            // ski area's objects into this one.
            if self.objects[object].is_non_operating_lift() {
                found.push(object);
                continue;
            }
            found.extend(self.visit_object(ctx, object, visited));
        }
        found
    }

    // ----------------------------------------------------------------------------------
    // Helpers on members
    // ----------------------------------------------------------------------------------

    /// `getActivitiesBasedOnRuns`, in the canonical activity order.
    fn activities_based_on_runs(&self, members: &[usize]) -> Vec<SkiAreaActivity> {
        let mut found = HashSet::new();
        for &m in members {
            let o = &self.objects[m];
            if o.kind() == FeatureType::Run && !o.is_only_in_ski_area_polygon_run() {
                for &a in &o.activities {
                    if is_ski_area_activity(a) {
                        found.insert(a);
                    }
                }
            }
        }
        ALL_ACTIVITIES
            .iter()
            .copied()
            .filter(|a| found.contains(a))
            .collect()
    }

    fn mark_part_of_ski_area(&mut self, ski_area_id: &str, members: &[usize], in_polygon: bool) {
        for &m in members {
            let o = &mut self.objects[m];
            if !o.ski_areas.iter().any(|s| s == ski_area_id) {
                o.ski_areas.push(ski_area_id.to_owned());
                self.members
                    .entry(ski_area_id.to_owned())
                    .or_default()
                    .push(m);
            }
            o.is_in_ski_area_polygon = o.is_in_ski_area_polygon || in_polygon;
            o.is_basis_for_new_ski_area = false;
        }
    }

    fn set_ski_area_activities(&mut self, ski_area: usize, activities: Vec<SkiAreaActivity>) {
        let o = &mut self.objects[ski_area];
        o.activities = activities.clone();
        if let Payload::SkiArea { properties, .. } = &mut o.payload {
            properties.summary.activities = activities;
        }
    }

    fn remove(&mut self, index: usize) {
        self.objects[index].alive = false;
    }

    fn length_km(&self, object: usize) -> f64 {
        let o = &self.objects[object];
        let raw = turf::length_km(&o.geometry);
        if matches!(o.geometry, Geometry::Polygon(_)) {
            raw / 3.0
        } else {
            raw
        }
    }

    // ----------------------------------------------------------------------------------
    // Steps of performClustering
    // ----------------------------------------------------------------------------------

    /// `assignSkiAreaActivitiesAndGeometryBasedOnMemberObjects`: ski areas with no declared
    /// activities (OSM site relations, mostly) take them, and a position, from their members.
    fn assign_activities_and_geometry_from_members(&mut self) {
        for ski_area in self.ski_areas(false, None) {
            if !self.objects[ski_area].activities.is_empty() {
                continue;
            }
            let id = self.objects[ski_area].key.clone();
            let members = self.members_of(&id);
            if members.is_empty() {
                continue;
            }
            let activities = self.activities_based_on_runs(&members);
            let geometries: Vec<&Geometry> =
                members.iter().map(|&m| &self.objects[m].geometry).collect();
            let point = turf::ski_area_geometry(&geometries);
            let o = &mut self.objects[ski_area];
            o.activities = activities.clone();
            o.geometry = Geometry::Point(point);
            if let Payload::SkiArea {
                properties,
                is_polygon,
                ..
            } = &mut o.payload
            {
                *is_polygon = false;
                properties.summary.activities = activities;
            }
            self.reindex_ski_area(ski_area);
        }
    }

    /// `assignObjectsToSkiAreas`, run sequentially (the concurrent branch upstream is for
    /// passes whose result does not depend on order).
    fn assign_objects_to_ski_areas(&mut self, options: &AssignOptions) {
        for ski_area in self.ski_areas(options.only_in_polygon, Some(options.source)) {
            let Some(members) = self.process_ski_area_for_object_assignment(ski_area, options)
            else {
                continue;
            };
            let id = self.objects[ski_area].key.clone();
            self.mark_part_of_ski_area(&id, &members, options.only_in_polygon);

            if self.objects[ski_area].activities.is_empty() {
                let activities = self.activities_based_on_runs(&members);
                self.set_ski_area_activities(ski_area, activities);
            }
        }
    }

    /// `assignObjectsByPartialSkiAreaOverlap`: unclaimed runs and lifts that partially
    /// overlap one or more OSM polygon ski areas join the unique ski area covering the
    /// largest fraction of their length/area, provided that fraction is at least 0.5.
    fn assign_objects_by_partial_ski_area_overlap(&mut self) {
        let mut matches_by_obj: HashMap<usize, Vec<(String, f64)>> = HashMap::new();

        for area_idx in self.ski_areas(true, Some(SourceType::Openstreetmap)) {
            let area = &self.objects[area_idx];
            let envelope = aabb(spatial::bbox(&area.geometry));
            for entry in self.tree.locate_in_envelope_intersecting(envelope) {
                let obj_idx = entry.index;
                let obj = &self.objects[obj_idx];
                if !obj.alive
                    || !matches!(obj.kind(), FeatureType::Run | FeatureType::Lift)
                    || obj.only_in_ski_area_polygon
                    || obj.is_in_ski_area_site
                    || !obj.ski_areas.is_empty()
                    || obj.activities.is_empty()
                {
                    continue;
                }
                if !area.activities.is_empty()
                    && !obj.activities.iter().any(|a| area.activities.contains(a))
                {
                    continue;
                }
                if !spatial::intersects(&obj.geometry, &area.geometry)
                    || spatial::covered_by(&obj.geometry, &area.geometry)
                {
                    continue;
                }
                if let Some(fraction) = spatial::overlap_fraction(&obj.geometry, &area.geometry)
                    && fraction >= 0.5
                {
                    matches_by_obj
                        .entry(obj_idx)
                        .or_default()
                        .push((area.key.clone(), fraction));
                }
            }
        }

        let mut winners: Vec<(usize, String)> = Vec::new();
        for (obj_idx, mut candidates) in matches_by_obj {
            candidates.sort_by(|a, b| b.1.total_cmp(&a.1));
            let is_strict_winner = candidates.len() == 1 || candidates[0].1 != candidates[1].1;
            if is_strict_winner {
                winners.push((obj_idx, candidates.swap_remove(0).0));
            }
        }
        winners.sort_by(|a, b| self.objects[a.0].key.cmp(&self.objects[b.0].key));

        for (obj_idx, area_key) in winners {
            let o = &mut self.objects[obj_idx];
            if !o.ski_areas.is_empty() {
                continue;
            }
            o.ski_areas.push(area_key.clone());
            o.is_basis_for_new_ski_area = false;
            o.is_partial_ski_area_match = true;
            self.members.entry(area_key).or_default().push(obj_idx);
        }
    }

    fn process_ski_area_for_object_assignment(
        &mut self,
        ski_area: usize,
        options: &AssignOptions,
    ) -> Option<Vec<usize>> {
        let id = self.objects[ski_area].key.clone();
        let declared = self.objects[ski_area].activities.clone();
        let activities = if declared.is_empty() {
            ALL_ACTIVITIES.to_vec()
        } else {
            declared
        };

        let ctx = if options.only_in_polygon {
            let geometry = self.objects[ski_area].geometry.clone();
            assert!(
                matches!(geometry, Geometry::Polygon(_) | Geometry::MultiPolygon(_)),
                "Ski area geometry must be a polygon."
            );
            Context {
                id: id.clone(),
                activities,
                search_type: SearchType::Contains,
                search_polygon: Some(geometry),
                is_fixed_search_area: true,
                exclude_assigned: options.only_if_not_already_assigned,
                exclude_partial_ski_area_matches: false,
                buffer_km: None,
            }
        } else {
            Context {
                id: id.clone(),
                activities,
                search_type: SearchType::Intersects,
                search_polygon: None,
                is_fixed_search_area: false,
                exclude_assigned: options.only_if_not_already_assigned,
                exclude_partial_ski_area_matches: false,
                buffer_km: None,
            }
        };

        let mut visited = HashSet::from([ski_area]);
        let members = self.visit_object(&ctx, ski_area, &mut visited);

        // Runs that only join a containing polygon never decide whether it is kept.
        let objects_deciding_removal: Vec<usize> = members
            .iter()
            .copied()
            .filter(|&m| !self.objects[m].is_only_in_ski_area_polygon_run())
            .collect();

        let no_objects = options.remove_if_no_objects_found
            && !objects_deciding_removal
                .iter()
                .any(|&m| !self.objects[m].is_ski_area());
        if no_objects {
            let geometry = self.objects[ski_area].geometry.clone();
            let nearby = self.find_nearby_ski_areas(
                &geometry,
                SourceType::SkimapOrg,
                MAX_SKI_AREA_MERGE_DISTANCE_KM,
            );
            if nearby.is_empty() {
                self.remove(ski_area);
                return None;
            }
        }

        let lifts_and_runs: Vec<usize> = objects_deciding_removal
            .iter()
            .copied()
            .filter(|&m| matches!(self.objects[m].kind(), FeatureType::Lift | FeatureType::Run))
            .collect();
        let total_length: f64 = lifts_and_runs.iter().map(|&m| self.length_km(m)).sum();

        // Coverage is measured against each site=piste relation individually, not all of
        // them combined: a polygon that duplicates one site relation should give way to it,
        // but an umbrella polygon spanning several sub-areas, each with its own relation,
        // is a duplicate of none of them and must be kept.
        let mut length_by_site: Vec<(String, f64)> = Vec::new();
        for &m in &lifts_and_runs {
            let length = self.length_km(m);
            for site in &self.objects[m].site_ski_areas {
                match length_by_site.iter_mut().find(|(s, _)| s == site) {
                    Some(entry) => entry.1 += length,
                    None => length_by_site.push((site.clone(), length)),
                }
            }
        }
        let largest = length_by_site.iter().map(|(_, l)| *l).fold(0.0, f64::max);
        if options.remove_if_substantial_number_of_objects_in_ski_area_site
            && total_length > 0.0
            && largest / total_length > 0.5
        {
            self.remove(ski_area);
            return None;
        }

        Some(members)
    }

    /// `mergeSkimapOrgWithOpenStreetMapSkiAreas`.
    fn merge_skimap_into_openstreetmap(&mut self) {
        let mut processed: HashSet<String> = HashSet::new();
        for ski_area in self.ski_areas(false, Some(SourceType::SkimapOrg)) {
            let id = self.objects[ski_area].key.clone();
            if processed.contains(&id) {
                continue;
            }
            let to_merge = self.ski_areas_to_merge_into(ski_area);
            if to_merge.is_empty() {
                continue;
            }

            // If a target already holds sources from other Skimap.org ski areas, those are
            // related and count as processed too.
            processed.insert(id.clone());
            for &target in &to_merge {
                for source in &self.objects[target].ski_area_properties().sources {
                    if source.source_type == SourceType::SkimapOrg {
                        processed.insert(source.id.clone());
                    }
                }
            }

            let skimap = self.snapshot_ski_area(ski_area);
            for &target in &to_merge {
                self.merge_into(target, &skimap);
            }
            self.remove(ski_area);
        }
    }

    fn ski_areas_to_merge_into(&self, ski_area: usize) -> Vec<usize> {
        let o = &self.objects[ski_area];
        let activities = if o.activities.is_empty() {
            ALL_ACTIVITIES.to_vec()
        } else {
            o.activities.clone()
        };
        let ctx = Context {
            id: o.key.clone(),
            activities,
            search_type: SearchType::Intersects,
            search_polygon: None,
            is_fixed_search_area: true,
            exclude_assigned: false,
            exclude_partial_ski_area_matches: true,
            buffer_km: Some(MAX_SKI_AREA_MERGE_DISTANCE_KM),
        };
        let nearby = self.find_nearby(&[&o.geometry], &ctx, &mut HashSet::new());
        let mut other_ids: Vec<String> = Vec::new();
        for n in nearby {
            for id in &self.objects[n].ski_areas {
                if !other_ids.contains(id) {
                    other_ids.push(id.clone());
                }
            }
        }

        let mut candidates: BTreeMap<String, usize> = BTreeMap::new();
        for id in &other_ids {
            if let Some(&i) = self.by_key.get(id)
                && self.objects[i].alive
                && self.objects[i].is_ski_area()
                && self.objects[i].source() != o.source()
            {
                candidates.insert(id.clone(), i);
            }
        }
        if matches!(o.geometry, Geometry::Point(_)) {
            for i in self.find_nearby_ski_areas(
                &o.geometry,
                SourceType::Openstreetmap,
                MAX_SKI_AREA_MERGE_DISTANCE_KM,
            ) {
                if self.objects[i].source() != o.source() {
                    candidates.insert(self.objects[i].key.clone(), i);
                }
            }
        }
        candidates.into_values().collect()
    }

    fn snapshot_ski_area(&self, index: usize) -> SkiAreaSnapshot {
        let o = &self.objects[index];
        let Payload::SkiArea {
            properties,
            is_polygon,
            ..
        } = &o.payload
        else {
            panic!("not a ski area");
        };
        SkiAreaSnapshot {
            geometry: o.geometry.clone(),
            is_polygon: *is_polygon,
            activities: o.activities.clone(),
            properties: properties.clone(),
        }
    }

    /// `mergeSkiAreaObjects(target, [other])` applied to the target.
    fn merge_into(&mut self, target: usize, other: &SkiAreaSnapshot) {
        let own = self.snapshot_ski_area(target);
        let primary_placeholder = is_placeholder(&own.geometry);
        let other_placeholder = is_placeholder(&other.geometry);
        let use_other_geometry = primary_placeholder && !other_placeholder;

        let activities = unique(own.activities.iter().chain(&other.activities).copied());
        let mut properties = own.properties.clone();
        properties.summary.name = own
            .properties
            .summary
            .name
            .clone()
            .filter(|n| !n.is_empty())
            .or_else(|| other.properties.summary.name.clone());
        properties.summary.activities = unique(
            own.properties
                .summary
                .activities
                .iter()
                .chain(&other.properties.summary.activities)
                .copied(),
        );
        properties.sources = unique_sources(
            own.properties
                .sources
                .iter()
                .chain(&other.properties.sources),
        );
        properties.summary.status = own
            .properties
            .summary
            .status
            .or(other.properties.summary.status);
        properties.websites = merged_websites(&own.properties, &other.properties);
        properties.wikidata_id = own
            .properties
            .wikidata_id
            .clone()
            .filter(|w| !w.is_empty())
            .or_else(|| other.properties.wikidata_id.clone());
        properties.places = unique_places(
            &own.properties
                .places
                .iter()
                .chain(&other.properties.places)
                .cloned()
                .collect::<Vec<_>>(),
        );

        let o = &mut self.objects[target];
        if use_other_geometry {
            o.geometry = other.geometry.clone();
        }
        o.activities = activities;
        if let Payload::SkiArea {
            properties: p,
            is_polygon,
            ..
        } = &mut o.payload
        {
            *p = properties;
            if use_other_geometry {
                *is_polygon = other.is_polygon;
            }
        }
        if use_other_geometry {
            self.reindex_ski_area(target);
        }
    }

    /// `generateSkiAreasForUnassignedObjects`.
    fn generate_ski_areas_for_unassigned(&mut self) {
        // The run to start from is the first, in key order, that is still the basis for a new ski
        // area. That flag is only ever cleared, so the candidates are listed once and walked past
        // as they stop qualifying, rather than searched for afresh each time.
        let candidates: Vec<usize> = self
            .by_key
            .values()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive && o.kind() == FeatureType::Run && o.is_basis_for_new_ski_area
            })
            .collect();
        let mut cursor = 0;
        let mut last_processed: Option<String> = None;
        loop {
            while cursor < candidates.len() && {
                let o = &self.objects[candidates[cursor]];
                !(o.alive && o.is_basis_for_new_ski_area)
            } {
                cursor += 1;
            }
            let Some(&run) = candidates.get(cursor) else {
                break;
            };
            let key = self.objects[run].key.clone();
            if last_processed.as_deref() == Some(key.as_str()) {
                self.objects[run].is_basis_for_new_ski_area = false;
                continue;
            }
            last_processed = Some(key);
            self.generate_ski_area_for_run(run);
        }
    }

    fn generate_ski_area_for_run(&mut self, run: usize) {
        let provisional = format!("provisional:{}", self.objects[run].key);
        let mut activities: Vec<SkiAreaActivity> = self.objects[run]
            .activities
            .iter()
            .copied()
            .filter(|a| is_ski_area_activity(*a))
            .collect();

        let ctx = Context {
            id: provisional,
            activities: activities.clone(),
            search_type: SearchType::Intersects,
            search_polygon: None,
            is_fixed_search_area: false,
            exclude_assigned: false,
            exclude_partial_ski_area_matches: false,
            buffer_km: None,
        };
        let mut visited = HashSet::from([run]);
        let mut members = self.visit_object(&ctx, run, &mut visited);

        if activities.contains(&SkiAreaActivity::Downhill)
            && !members.iter().any(|&m| {
                self.objects[m].kind() == FeatureType::Lift
                    && !self.objects[m].is_non_operating_lift()
            })
        {
            activities.retain(|a| *a != SkiAreaActivity::Downhill);
            members.retain(|&m| {
                self.objects[m]
                    .activities
                    .iter()
                    .any(|a| *a != SkiAreaActivity::Downhill && is_ski_area_activity(*a))
            });
        }

        if activities.is_empty() || members.is_empty() {
            self.objects[run].is_basis_for_new_ski_area = false;
            return;
        }
        self.create_generated_ski_area(activities, members);
    }

    fn create_generated_ski_area(&mut self, activities: Vec<SkiAreaActivity>, members: Vec<usize>) {
        let mut sorted = members;
        sorted.sort_by(|&a, &b| self.objects[a].key.cmp(&self.objects[b].key));
        let keys: Vec<&str> = sorted
            .iter()
            .map(|&m| self.objects[m].key.as_str())
            .collect();
        let id = generated_ski_area_id(&keys);
        let geometries: Vec<&Geometry> =
            sorted.iter().map(|&m| &self.objects[m].geometry).collect();
        let point = turf::ski_area_geometry(&geometries);
        let geometry = Geometry::Point(point);

        let convention =
            openskidata_format::convention::run_difficulty_convention_at(point[0], point[1]);
        let hint =
            compute_viewport_hint(&[&[[point[0], point[1], 0.0]]]).expect("a point has a hint");
        let properties = SkiAreaProperties {
            summary: SkiAreaSummaryProperties {
                feature_type: FeatureType::SkiArea,
                id: id.clone(),
                name: None,
                activities: activities.clone(),
                status: Some(Status::Operating),
            },
            sources: Vec::new(),
            statistics: None,
            run_convention: convention,
            websites: Vec::new(),
            wikidata_id: None,
            places: Vec::new(),
            viewport_hint: hint,
        };
        self.insert(Obj {
            key: id.clone(),
            alive: true,
            geometry,
            elevations: None,
            ski_areas: vec![id.clone()],
            activities,
            is_in_ski_area_polygon: false,
            is_in_ski_area_site: false,
            only_in_ski_area_polygon: false,
            is_partial_ski_area_match: false,
            site_ski_areas: Vec::new(),
            is_basis_for_new_ski_area: false,
            payload: Payload::SkiArea {
                properties,
                source: SourceType::Openstreetmap,
                is_polygon: false,
            },
        });
        if let Some(&index) = self.by_key.get(&id) {
            self.reindex_ski_area(index);
        }
        self.mark_part_of_ski_area(&id, &sorted, false);
    }

    /// `LiftStationAssociator.associateStationsWithLifts`: each lift station is snapped to
    /// the closest lift within 30 m and recorded on it; stations with no lift in range are
    /// removed.
    fn associate_lift_stations(&mut self, elevation: Option<&ElevationLoader<'_>>) {
        const THRESHOLD_KM: f64 = 0.03;

        let stations: Vec<usize> = self
            .by_key
            .values()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive
                    && matches!(
                        &o.payload,
                        Payload::Spot { properties } if matches!(properties.kind, SpotKind::LiftStation { .. })
                    )
            })
            .collect();

        let mut stations_by_lift: Vec<(usize, Vec<String>)> = Vec::new();
        let mut orphaned: Vec<usize> = Vec::new();
        let mut snapped: Vec<(usize, String, Position)> = Vec::new();

        for station in stations {
            let Some((lift, point)) = self.find_best_lift(station, THRESHOLD_KM) else {
                orphaned.push(station);
                continue;
            };
            let lift_key = self.objects[lift].key.clone();
            let station_key = self.objects[station].key.clone();

            // A station without a position gets one from its own elevation (before it is
            // snapped) against the range of the lift's.
            let station_elevation = self.objects[station]
                .elevations
                .as_ref()
                .and_then(|z| z.first().copied());
            let inferred =
                infer_station_position(station_elevation, self.objects[lift].elevations.as_deref());

            let station_building = self.building_of_station(station, lift, point);

            let o = &mut self.objects[station];
            o.geometry = Geometry::Point(point);
            if let Payload::Spot { properties } = &mut o.payload
                && let SpotKind::LiftStation {
                    lift_id,
                    position,
                    building,
                    ..
                } = &mut properties.kind
            {
                *building = station_building.map(Box::new);
                *lift_id = lift_key;
                if position.is_none() {
                    *position = inferred;
                }
            }

            snapped.push((station, station_key.clone(), point));

            match stations_by_lift.iter_mut().find(|(l, _)| *l == lift) {
                Some((_, keys)) => keys.push(station_key),
                None => stations_by_lift.push((lift, vec![station_key])),
            }
        }

        if let Some(loader) = elevation {
            let points: Vec<Position> = snapped.iter().map(|(_, _, point)| *point).collect();
            loader.preload_elevations(&points);
        }

        for (station, station_key, point) in snapped {
            // Snapped onto the lift, the station is where its old elevation no longer applies.
            // With a lookup it is elevated again at its new position; if that fails upstream
            // stops, whereas here it is left without one.
            self.objects[station].elevations =
                elevation.and_then(|loader| {
                    match geometry_elevations(loader, &Geometry::Point(point)) {
                        Ok(z) => Some(z),
                        Err(error) => {
                            tracing::warn!(
                                "no elevation for the snapped station {station_key}: {error}"
                            );
                            None
                        }
                    }
                });
        }

        for (lift, keys) in stations_by_lift {
            if let Payload::Lift { station_ids, .. } = &mut self.objects[lift].payload {
                *station_ids = keys;
            }
        }
        for station in orphaned {
            self.remove(station);
        }
    }

    /// The building of a mapped station that is being snapped to `point` on `lift`.
    fn building_of_station(
        &self,
        station: usize,
        lift: usize,
        point: Position,
    ) -> Option<LiftStationBuilding> {
        let o = &self.objects[station];
        let (Geometry::Point(mapped), Payload::Spot { properties }) = (&o.geometry, &o.payload)
        else {
            return None;
        };
        let source = properties.base.sources.first()?;
        let end = lift_ends(&self.objects[lift].geometry)
            .into_iter()
            .flatten()
            .find(|end| osd_turf::distance_km(*end, point) <= STATION_AT_END_KM);
        self.station_buildings
            .find(Some((*mapped, &source.id)), end)
            .cloned()
    }

    /// Creates a station at each end of an operating lift that is in a building but has no
    /// mapped station.
    ///
    /// This comes last, so that stations nobody mapped have no say in which ski areas there are
    /// or what describes them.
    fn add_stations_in_unmapped_buildings(&mut self, geocoder: Option<&dyn Geocoder>) {
        let lifts: Vec<usize> = self
            .by_key
            .values()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive
                    && matches!(
                        &o.payload,
                        // An ordinary railway's way ends wherever the mapper split it.
                        Payload::Lift { properties, lift_type, .. }
                            if properties.status == Status::Operating
                                && *lift_type != LiftType::Railway
                    )
            })
            .collect();
        let mut added = 0;
        for lift in lifts {
            let Some(ends) = lift_ends(&self.objects[lift].geometry) else {
                continue;
            };
            for (end, is_last) in [(ends[0], false), (ends[1], true)] {
                let Some(building) = self.station_buildings.find(None, Some(end)).cloned() else {
                    continue;
                };
                if self.has_station(lift, end, &building) {
                    continue;
                }
                let id = feature_id("spot", "Point", |w| w.position(&[end[0], end[1]]));
                // Already the station of another lift that ends at the same node.
                if self.by_key.contains_key(&id) {
                    continue;
                }
                self.add_station(lift, end, is_last, id, building, geocoder);
                added += 1;
            }
        }
        tracing::info!("added {added} lift stations that are only mapped as a building");
    }

    /// Whether a lift has a station at one of its ends, or in the building there.
    fn has_station(&self, lift: usize, end: Position, at: &LiftStationBuilding) -> bool {
        let Payload::Lift { station_ids, .. } = &self.objects[lift].payload else {
            return false;
        };
        station_ids
            .iter()
            .filter_map(|id| self.by_key.get(id))
            .map(|&i| &self.objects[i])
            .filter(|o| o.alive)
            .any(|o| {
                let near = matches!(o.geometry, Geometry::Point(p)
                    if osd_turf::distance_km(p, end) <= STATION_AT_END_KM);
                near || matches!(&o.payload, Payload::Spot { properties }
                    if matches!(&properties.kind, SpotKind::LiftStation { building: Some(b), .. }
                        if b.sources == at.sources))
            })
    }

    fn add_station(
        &mut self,
        lift: usize,
        end: Position,
        is_last: bool,
        id: String,
        building: LiftStationBuilding,
        geocoder: Option<&dyn Geocoder>,
    ) {
        let o = &self.objects[lift];
        let Payload::Lift { properties, .. } = &o.payload else {
            return;
        };
        let geometry = Geometry::Point(end);
        let elevation = o
            .elevations
            .as_ref()
            .and_then(|z| if is_last { z.last() } else { z.first() }.copied());
        let elevations = elevation.map(|z| vec![z]);
        let places = match geocoder.map(|g| geocode_geometry(g, &geometry)) {
            Some(Ok(places)) => places,
            Some(Err(error)) => {
                tracing::warn!("failed geocoding {id}: {error}");
                Vec::new()
            }
            None => Vec::new(),
        };
        let kind = SpotKind::LiftStation {
            name: None,
            position: infer_station_position(elevation, o.elevations.as_deref()),
            entry: None,
            exit: None,
            operator: None,
            building: Some(Box::new(building)),
            lift_id: o.key.clone(),
        };
        let station = Obj {
            key: id.clone(),
            alive: true,
            elevations: elevations.clone(),
            ski_areas: o.ski_areas.clone(),
            activities: spot_activities(&kind),
            is_in_ski_area_polygon: o.is_in_ski_area_polygon,
            is_in_ski_area_site: o.is_in_ski_area_site,
            only_in_ski_area_polygon: false,
            is_partial_ski_area_match: false,
            site_ski_areas: o.site_ski_areas.clone(),
            is_basis_for_new_ski_area: false,
            payload: Payload::Spot {
                properties: SpotProperties {
                    base: SpotBaseProperties {
                        feature_type: FeatureType::Spot,
                        id: id.clone(),
                        ski_areas: Vec::new(),
                        sources: properties.sources.clone(),
                        places,
                        viewport_hint: hint_for(&[(&geometry, elevations.as_deref())]),
                    },
                    kind,
                },
            },
            geometry,
        };
        self.insert(station);
        if let Payload::Lift { station_ids, .. } = &mut self.objects[lift].payload {
            station_ids.push(id);
        }
    }

    /// `findBestLift`: the nearest lift within `threshold_km` of a station, and the point on
    /// it closest to the station. A tie goes to the lift that shares a ski area with the
    /// station.
    fn find_best_lift(&self, station: usize, threshold_km: f64) -> Option<(usize, Position)> {
        let s = &self.objects[station];
        let ctx = Context {
            id: s.key.clone(),
            activities: Vec::new(),
            search_type: SearchType::Intersects,
            search_polygon: None,
            is_fixed_search_area: true,
            exclude_assigned: false,
            exclude_partial_ski_area_matches: false,
            buffer_km: Some(threshold_km),
        };
        let Geometry::Point(station_point) = s.geometry else {
            return None;
        };
        let candidates = self.find_nearby(&[&s.geometry], &ctx, &mut HashSet::new());

        let mut best: Option<(usize, Position, f64)> = None;
        for lift in candidates
            .into_iter()
            .filter(|&c| self.objects[c].kind() == FeatureType::Lift)
        {
            let (point, distance) =
                closest_point_on_lift(&self.objects[lift].geometry, station_point);
            if distance > threshold_km {
                continue;
            }
            match best {
                None => best = Some((lift, point, distance)),
                Some((best_lift, _, best_distance)) => {
                    if distance < best_distance {
                        best = Some((lift, point, distance));
                    } else if distance == best_distance {
                        let shares = |l: usize| {
                            self.objects[l]
                                .ski_areas
                                .iter()
                                .any(|a| s.ski_areas.contains(a))
                        };
                        if shares(lift) && !shares(best_lift) {
                            best = Some((lift, point, distance));
                        }
                    }
                }
            }
        }
        best.map(|(lift, point, _)| (lift, point))
    }

    /// `augmentSkiAreasBasedOnAssignedLiftsAndRuns`.
    fn augment_ski_areas(&mut self, geocoder: Option<&dyn Geocoder>) {
        let ski_areas = self.ski_areas(false, None);
        if let Some(geocoder) = geocoder {
            let centroids: Vec<Position> = ski_areas
                .iter()
                .filter_map(|&ski_area| {
                    let id = &self.objects[ski_area].key;
                    let members = self.members_of(id);
                    let no_skimap_source = !self.objects[ski_area]
                        .ski_area_properties()
                        .sources
                        .iter()
                        .any(|s| s.source_type == SourceType::SkimapOrg);
                    if members.is_empty() && no_skimap_source {
                        return None;
                    }
                    if members.iter().any(|&m| !self.places_of(m).is_empty()) {
                        return None;
                    }
                    Some(turf::centroid(&[&self.objects[ski_area].geometry]))
                })
                .collect();
            geocoder.preload(&centroids);
        }
        for ski_area in ski_areas {
            let id = self.objects[ski_area].key.clone();
            let members = self.members_of(&id);
            let no_skimap_source = !self.objects[ski_area]
                .ski_area_properties()
                .sources
                .iter()
                .any(|s| s.source_type == SourceType::SkimapOrg);
            if members.is_empty() && no_skimap_source {
                self.remove(ski_area);
                continue;
            }

            let properties = self.objects[ski_area].ski_area_properties().clone();
            let non_operating_area = properties
                .summary
                .status
                .is_some_and(|s| s != Status::Operating);
            let describing: Vec<usize> = if non_operating_area {
                members.clone()
            } else {
                members
                    .iter()
                    .copied()
                    .filter(|&m| !self.objects[m].is_non_operating_lift())
                    .collect()
            };

            let statistics = stats::ski_area_statistics(
                &describing
                    .iter()
                    .map(|&m| stats::Member {
                        geometry: &self.objects[m].geometry,
                        elevations: self.objects[m].elevations.as_deref(),
                        kind: match &self.objects[m].payload {
                            Payload::Run {
                                difficulty,
                                snowmaking,
                                snowfarming,
                                ..
                            } => stats::MemberKind::Run {
                                difficulty: *difficulty,
                                activities: &self.objects[m].activities,
                                snowmaking: *snowmaking,
                                snowfarming: *snowfarming,
                            },
                            Payload::Lift { lift_type, .. } => stats::MemberKind::Lift {
                                lift_type: *lift_type,
                            },
                            _ => stats::MemberKind::Other,
                        },
                    })
                    .collect::<Vec<_>>(),
            );

            // Only runs grant an activity; Skimap.org's are a fallback for areas whose runs
            // yield none.
            let run_activities = self.activities_based_on_runs(&members);
            let activities = if run_activities.is_empty() {
                properties.summary.activities.clone()
            } else {
                run_activities
            };

            let geometry = self.objects[ski_area].geometry.clone();
            let hint_geometries: Vec<(&Geometry, Option<&[f64]>)> = if describing.is_empty() {
                vec![(&geometry, None)]
            } else {
                describing
                    .iter()
                    .map(|&m| {
                        (
                            &self.objects[m].geometry,
                            self.objects[m].elevations.as_deref(),
                        )
                    })
                    .collect()
            };
            let viewport_hint = hint_for(&hint_geometries);

            let mut updated = properties;
            updated.summary.activities = activities.clone();
            updated.statistics = Some(statistics);
            updated.run_convention = convention_for(&geometry);
            updated.viewport_hint = viewport_hint;

            let member_places: Vec<Place> =
                members.iter().flat_map(|&m| self.places_of(m)).collect();
            if !member_places.is_empty() {
                updated.places = sort_places(&unique_places(&member_places));
            } else if let Some(geocoder) = geocoder {
                // No member has a place: geocode the ski area's centroid instead.
                let centre = turf::centroid(&[&geometry]);
                match geocoder.geocode(centre) {
                    Ok(Some(place)) => updated.places = vec![place],
                    Ok(None) => {}
                    Err(error) => tracing::warn!("failed geocoding {centre:?}: {error}"),
                }
            }

            let o = &mut self.objects[ski_area];
            o.activities = activities;
            if let Payload::SkiArea { properties, .. } = &mut o.payload {
                *properties = updated;
            }
        }
    }

    fn places_of(&self, object: usize) -> Vec<Place> {
        match &self.objects[object].payload {
            Payload::Run { properties, .. } => properties.places.clone(),
            Payload::Lift { properties, .. } => properties.places.clone(),
            Payload::Spot { properties } => properties.base.places.clone(),
            Payload::SkiArea { properties, .. } => properties.places.clone(),
        }
    }

    /// `removeSkiAreasWithoutGeometry`.
    fn remove_ski_areas_without_geometry(&mut self) {
        for ski_area in self.ski_areas(false, Some(SourceType::Openstreetmap)) {
            if is_placeholder(&self.objects[ski_area].geometry) {
                self.remove(ski_area);
            }
        }
    }

    // ----------------------------------------------------------------------------------
    // The whole stage and the export
    // ----------------------------------------------------------------------------------

    /// `performClustering`, without the steps that need external services.
    pub fn cluster(&mut self) {
        self.cluster_with(&Enrichment::default());
    }

    /// `performClustering`, geocoding if a geocoder is given: runs, lifts and spots by their
    /// geometries once the ski areas are generated, and ski areas without any member place by
    /// their centroids while they are augmented.
    pub fn cluster_with(&mut self, enrichment: &Enrichment<'_>) {
        let geocoder = enrichment.geocoder;
        // Each step is timed, as upstream's performance monitor does, at `info` level.
        fn step<T>(label: &str, run: impl FnOnce() -> T) -> T {
            let started = std::time::Instant::now();
            let result = run();
            tracing::info!("{label}: {:?}{}", started.elapsed(), memory_note());
            result
        }
        step("assign activities and geometry from members", || {
            self.assign_activities_and_geometry_from_members()
        });
        step("assign objects in OSM polygon ski areas", || {
            self.assign_objects_to_ski_areas(&AssignOptions {
                source: SourceType::Openstreetmap,
                remove_if_no_objects_found: true,
                remove_if_substantial_number_of_objects_in_ski_area_site: true,
                only_in_polygon: true,
                only_if_not_already_assigned: false,
            })
        });
        step(
            "assign unclaimed lifts and runs by partial ski area overlap",
            || self.assign_objects_by_partial_ski_area_overlap(),
        );
        step("assign nearby objects to OSM ski areas", || {
            self.assign_objects_to_ski_areas(&AssignOptions {
                source: SourceType::Openstreetmap,
                remove_if_no_objects_found: false,
                remove_if_substantial_number_of_objects_in_ski_area_site: false,
                only_in_polygon: false,
                only_if_not_already_assigned: true,
            })
        });
        step("merge skimap.org and OpenStreetMap ski areas", || {
            self.merge_skimap_into_openstreetmap()
        });
        step("assign nearby objects to skimap.org ski areas", || {
            self.assign_objects_to_ski_areas(&AssignOptions {
                source: SourceType::SkimapOrg,
                remove_if_no_objects_found: false,
                remove_if_substantial_number_of_objects_in_ski_area_site: false,
                only_in_polygon: false,
                only_if_not_already_assigned: true,
            })
        });
        step("generate ski areas for unassigned objects", || {
            self.generate_ski_areas_for_unassigned()
        });
        if let Some(geocoder) = geocoder {
            step("geocode objects", || self.geocode_objects(geocoder));
        }
        step("associate lift stations", || {
            self.associate_lift_stations(enrichment.elevation)
        });
        step("augment ski areas", || {
            self.augment_ski_areas(geocoder);
            if let Some(geocoder) = geocoder {
                geocoder.flush();
            }
        });
        step("remove ski areas without a geometry", || {
            self.remove_ski_areas_without_geometry()
        });
        step("add stations in unmapped buildings", || {
            self.add_stations_in_unmapped_buildings(geocoder);
            if let Some(geocoder) = geocoder {
                geocoder.flush();
            }
        });
    }

    /// `geocodeAllObjects`: the places along every run, lift and spot. An object whose lookup
    /// fails keeps the places it had, as upstream logs the failure and moves on.
    fn geocode_objects(&mut self, geocoder: &dyn Geocoder) {
        use rayon::prelude::*;
        let targets: Vec<usize> = self
            .by_key
            .values()
            .copied()
            .filter(|&i| {
                let o = &self.objects[i];
                o.alive && !o.is_ski_area()
            })
            .collect();
        let points: Vec<Position> = targets
            .iter()
            .filter_map(|&i| extract_points_along_geometry(&self.objects[i].geometry, 1.0).ok())
            .flatten()
            .collect();
        geocoder.preload(&points);
        let results: Vec<(usize, Result<Vec<Place>, String>)> = targets
            .par_iter()
            .map(|&i| (i, geocode_geometry(geocoder, &self.objects[i].geometry)))
            .collect();
        geocoder.flush();
        for (i, result) in results {
            match result {
                Ok(places) => match &mut self.objects[i].payload {
                    Payload::Run { properties, .. } => properties.places = places,
                    Payload::Lift { properties, .. } => properties.places = places,
                    Payload::Spot { properties } => properties.base.places = places,
                    Payload::SkiArea { .. } => {}
                },
                Err(error) => tracing::warn!("failed geocoding {}: {error}", self.objects[i].key),
            }
        }
    }

    /// `resolveSkiAreaSummaries`: the live ski areas among `ids`, in key order.
    fn summaries(&self, ids: &[String]) -> Vec<SkiAreaSummaryFeature> {
        let mut found: Vec<usize> = ids
            .iter()
            .filter_map(|id| self.by_key.get(id).copied())
            .filter(|&i| self.objects[i].alive && self.objects[i].is_ski_area())
            .collect();
        found.sort_by(|&a, &b| self.objects[a].key.cmp(&self.objects[b].key));
        found.dedup();
        found
            .into_iter()
            .map(|i| {
                let o = &self.objects[i];
                let p = o.ski_area_properties();
                SkiAreaSummaryFeature {
                    feature_tag: FeatureTag::Feature,
                    geometry: ski_area_geometry_out(&o.geometry),
                    properties: SkiAreaSummaryProperties {
                        feature_type: FeatureType::SkiArea,
                        id: p.summary.id.clone(),
                        name: p.summary.name.clone(),
                        activities: p.summary.activities.clone(),
                        status: p.summary.status,
                    },
                }
            })
            .collect()
    }

    pub fn export(&self) -> Result<ClusterOutput> {
        let mut out = ClusterOutput::default();
        for &i in self.by_key.values() {
            let o = &self.objects[i];
            if !o.alive {
                continue;
            }
            match &o.payload {
                Payload::SkiArea { properties, .. } => out.ski_areas.push(Feature {
                    geometry: o.geometry.clone(),
                    elevations: None,
                    properties: properties.clone(),
                }),
                Payload::Run { properties, .. } => {
                    let mut properties = properties.clone();
                    properties.ski_areas = self.summaries(&o.ski_areas);
                    out.runs.push(Feature {
                        geometry: o.geometry.clone(),
                        elevations: o.elevations.clone(),
                        properties,
                    });
                }
                Payload::Lift {
                    properties,
                    station_ids,
                    ..
                } => {
                    let mut properties = properties.clone();
                    properties.ski_areas = self.summaries(&o.ski_areas);
                    properties.stations = station_ids
                        .iter()
                        .filter_map(|id| self.by_key.get(id))
                        .filter(|&&i| self.objects[i].alive)
                        .filter_map(|&i| {
                            let station = &self.objects[i];
                            let Payload::Spot { properties } = &station.payload else {
                                return None;
                            };
                            let Geometry::Point(p) = station.geometry else {
                                return None;
                            };
                            Some(LiftStationSpotFeature {
                                feature_tag: FeatureTag::Feature,
                                geometry: SpotGeometry {
                                    geometry_type: PointTag::Point,
                                    coordinates: match station.elevations.as_deref() {
                                        Some([z]) => vec![p[0], p[1], *z],
                                        _ => vec![p[0], p[1]],
                                    },
                                },
                                properties: properties.clone(),
                            })
                        })
                        .collect();
                    out.lifts.push(Feature {
                        geometry: o.geometry.clone(),
                        elevations: o.elevations.clone(),
                        properties,
                    });
                }
                Payload::Spot { properties } => {
                    let mut properties = properties.clone();
                    properties.base.ski_areas = self.summaries(&o.ski_areas);
                    out.spots.push(Feature {
                        geometry: o.geometry.clone(),
                        elevations: o.elevations.clone(),
                        properties,
                    });
                }
            }
        }
        if out
            .ski_areas
            .iter()
            .any(|a| a.properties.summary.id.is_empty())
        {
            bail!("a ski area has no id");
        }
        Ok(out)
    }
}

struct AssignOptions {
    source: SourceType,
    remove_if_no_objects_found: bool,
    remove_if_substantial_number_of_objects_in_ski_area_site: bool,
    only_in_polygon: bool,
    only_if_not_already_assigned: bool,
}

struct SkiAreaSnapshot {
    geometry: Geometry,
    is_polygon: bool,
    activities: Vec<SkiAreaActivity>,
    properties: SkiAreaProperties,
}

// --------------------------------------------------------------------------------------
// Small helpers
// --------------------------------------------------------------------------------------

/// `findClosestPointOnLift`.
fn closest_point_on_lift(lift: &Geometry, station: Position) -> (Position, f64) {
    match lift {
        Geometry::LineString(line) => turf::nearest_point_on_line(line, station),
        Geometry::MultiLineString(lines) => {
            let mut best = ([f64::NAN, f64::NAN], f64::INFINITY);
            for line in lines {
                let (point, distance) = turf::nearest_point_on_line(line, station);
                if distance < best.1 {
                    best = (point, distance);
                }
            }
            best
        }
        other => panic!("a lift cannot have geometry {other:?}"),
    }
}

fn is_placeholder(geometry: &Geometry) -> bool {
    matches!(geometry, Geometry::Point(p) if p[0] == 360.0 && p[1] == 360.0)
}

fn unique<T: Copy + Eq + std::hash::Hash>(items: impl Iterator<Item = T>) -> Vec<T> {
    let mut seen = HashSet::new();
    items.filter(|i| seen.insert(*i)).collect()
}

fn unique_sources<'a>(sources: impl Iterator<Item = &'a Source>) -> Vec<Source> {
    let mut seen = HashSet::new();
    sources
        .filter(|s| seen.insert((s.source_type, s.id.clone())))
        .cloned()
        .collect()
}

/// `mergedWebsites`: prefer the websites of OpenStreetMap-only ski areas, since the two
/// sources' URLs usually differ slightly and cannot be de-duplicated.
fn merged_websites(a: &SkiAreaProperties, b: &SkiAreaProperties) -> Vec<String> {
    let osm_only: Vec<&SkiAreaProperties> = [a, b]
        .into_iter()
        .filter(|s| {
            s.sources
                .iter()
                .all(|src| src.source_type == SourceType::Openstreetmap)
                && !s.websites.is_empty()
        })
        .collect();
    let chosen: Vec<&SkiAreaProperties> = if osm_only.is_empty() {
        vec![a, b]
    } else {
        osm_only
    };
    let mut seen = HashSet::new();
    chosen
        .into_iter()
        .flat_map(|s| s.websites.iter())
        .filter(|w| seen.insert((*w).clone()))
        .cloned()
        .collect()
}

fn ski_area_geometry_out(geometry: &Geometry) -> SkiAreaGeometry {
    let pair = |p: &Position| vec![p[0], p[1]];
    match geometry {
        Geometry::Point(p) => SkiAreaGeometry::Point {
            coordinates: pair(p),
        },
        Geometry::Polygon(rings) => SkiAreaGeometry::Polygon {
            coordinates: rings.iter().map(|r| r.iter().map(pair).collect()).collect(),
        },
        Geometry::MultiPolygon(polygons) => SkiAreaGeometry::MultiPolygon {
            coordinates: polygons
                .iter()
                .map(|rings| rings.iter().map(|r| r.iter().map(pair).collect()).collect())
                .collect(),
        },
        other => panic!("a ski area cannot have geometry {other:?}"),
    }
}

fn convention_for(geometry: &Geometry) -> openskidata_format::RunDifficultyConvention {
    openskidata_format::convention::run_difficulty_convention_for_positions(
        turf::positions(geometry).into_iter().map(|p| (p[0], p[1])),
    )
    .expect("a geometry has positions")
}

/// The viewport hint of geometries and the elevations of their coordinates, where known (a
/// geometry without elevations counts as flat, as an unelevated one does upstream).
fn hint_for(items: &[(&Geometry, Option<&[f64]>)]) -> ViewportHint {
    let sequences: Vec<Vec<[f64; 3]>> = items
        .iter()
        .flat_map(|(geometry, elevations)| sequences_of(geometry, *elevations))
        .collect();
    let refs: Vec<&[[f64; 3]]> = sequences.iter().map(Vec::as_slice).collect();
    compute_viewport_hint(&refs).expect("members have positions")
}

fn sequences_of(geometry: &Geometry, elevations: Option<&[f64]>) -> Vec<Vec<[f64; 3]>> {
    let mut z = elevations.map(|e| e.iter().copied());
    let mut line = |l: &[Position]| -> Vec<[f64; 3]> {
        l.iter()
            .map(|p| {
                [
                    p[0],
                    p[1],
                    z.as_mut().and_then(Iterator::next).unwrap_or(0.0),
                ]
            })
            .collect()
    };
    match geometry {
        Geometry::Point(p) => vec![line(&[*p])],
        Geometry::LineString(l) => vec![line(l)],
        Geometry::MultiLineString(lines) => lines.iter().map(|l| line(l)).collect(),
        Geometry::Polygon(rings) => rings.iter().map(|r| line(r)).collect(),
        Geometry::MultiPolygon(polygons) => polygons
            .iter()
            .flat_map(|rings| rings.iter().map(|r| line(r)).collect::<Vec<_>>())
            .collect(),
    }
}

/// The first and last position of a lift mapped as one line.
fn lift_ends(geometry: &Geometry) -> Option<[Position; 2]> {
    match geometry {
        Geometry::LineString(line) => Some([*line.first()?, *line.last()?]),
        _ => None,
    }
}

/// `inferStationPosition`: where on its lift a station is, from its elevation against the range
/// of the lift's coordinates: the bottom quarter, the top quarter, or the middle. Nothing if the
/// station has no (or a zero) elevation or the lift has fewer than two.
fn infer_station_position(
    station_elevation: Option<f64>,
    lift_elevations: Option<&[f64]>,
) -> Option<LiftStationPosition> {
    let station = station_elevation.filter(|e| *e != 0.0 && !e.is_nan())?;
    let elevations = lift_elevations?;
    if elevations.len() < 2 {
        return None;
    }
    let min = elevations.iter().copied().fold(f64::INFINITY, f64::min);
    let max = elevations.iter().copied().fold(f64::NEG_INFINITY, f64::max);
    let range = max - min;
    let bottom_threshold = min + range * 0.25;
    let top_threshold = max - range * 0.25;
    Some(if station <= bottom_threshold {
        LiftStationPosition::Bottom
    } else if station >= top_threshold {
        LiftStationPosition::Top
    } else {
        LiftStationPosition::Mid
    })
}

/// `generatedSkiAreaID`: an RFC 4122 version 5 UUID of the sorted member keys.
pub fn generated_ski_area_id(member_keys: &[&str]) -> String {
    assert!(
        !member_keys.is_empty(),
        "Cannot derive a ski area ID from an empty member set"
    );
    const NAMESPACE: &str = "4f1a3c7e9b2d4e8a8f5c1d6b0a2e7c94";
    let mut sorted: Vec<&str> = member_keys.to_vec();
    sorted.sort_unstable();

    let mut hash = Sha1::new();
    let namespace: Vec<u8> = (0..NAMESPACE.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(&NAMESPACE[i..i + 2], 16).expect("hex"))
        .collect();
    hash.update(&namespace);
    hash.update(sorted.join("\n").as_bytes());
    let mut bytes = hash.finalize();
    bytes[6] = (bytes[6] & 0x0f) | 0x50;
    bytes[8] = (bytes[8] & 0x3f) | 0x80;
    let hex: String = bytes[..16].iter().map(|b| format!("{b:02x}")).collect();
    format!(
        "{}-{}-{}-{}-{}",
        &hex[0..8],
        &hex[8..12],
        &hex[12..16],
        &hex[16..20],
        &hex[20..32]
    )
}

/// The external services the stage can use. Without them, `places` stay empty and lift
/// stations keep no elevation of their own.
#[derive(Default, Clone, Copy)]
pub struct Enrichment<'a> {
    /// Reverse geocoding of objects and ski areas.
    pub geocoder: Option<&'a dyn Geocoder>,
    /// Elevations for lift stations once they are snapped onto their lifts.
    pub elevation: Option<&'a ElevationLoader<'a>>,
}

/// Runs the whole stage on typed input, without geocoding or elevation.
pub fn cluster(input: ClusterInput) -> Result<ClusterOutput> {
    cluster_enriched(input, &Enrichment::default())
}

/// Runs the whole stage on typed input, geocoding with `geocoder` if there is one.
pub fn cluster_with_geocoder(
    input: ClusterInput,
    geocoder: Option<&dyn Geocoder>,
) -> Result<ClusterOutput> {
    cluster_enriched(
        input,
        &Enrichment {
            geocoder,
            ..Enrichment::default()
        },
    )
}

/// Runs the whole stage on typed input, with the services in `enrichment`.
/// ` (memory 123 MB, peak 456 MB)` for the phase timings, where the platform tells.
fn memory_note() -> String {
    let Ok(status) = std::fs::read_to_string("/proc/self/status") else {
        return String::new();
    };
    let mb = |name: &str| -> Option<u64> {
        let kb: u64 = status
            .lines()
            .find_map(|l| l.strip_prefix(name))?
            .split_whitespace()
            .next()?
            .parse()
            .ok()?;
        Some(kb / 1024)
    };
    match (mb("VmRSS:"), mb("VmHWM:")) {
        (Some(now), Some(peak)) => format!(" (memory {now} MB, peak {peak} MB)"),
        _ => String::new(),
    }
}

pub fn cluster_enriched(input: ClusterInput, enrichment: &Enrichment<'_>) -> Result<ClusterOutput> {
    let started = std::time::Instant::now();
    let mut engine = Engine::load(input);
    tracing::info!(
        "load objects and build the index: {:?}{}",
        started.elapsed(),
        memory_note()
    );
    engine.cluster_with(enrichment);
    let started = std::time::Instant::now();
    let output = engine.export();
    tracing::info!("export: {:?}{}", started.elapsed(), memory_note());
    output
}

#[cfg(test)]
mod station_position_tests {
    use super::*;
    use LiftStationPosition::{Bottom, Mid, Top};

    // A lift from 1000 m to 2000 m: bottom up to 1250, top from 1750.
    const LIFT: [f64; 3] = [1000.0, 1500.0, 2000.0];

    #[test]
    fn the_quarters_of_the_lifts_range_decide_and_the_boundaries_belong_to_the_ends() {
        let at = |z| infer_station_position(Some(z), Some(&LIFT));
        assert_eq!(at(1000.0), Some(Bottom));
        assert_eq!(at(1250.0), Some(Bottom), "the boundary is bottom");
        assert_eq!(at(1250.1), Some(Mid));
        assert_eq!(at(1500.0), Some(Mid));
        assert_eq!(at(1749.9), Some(Mid));
        assert_eq!(at(1750.0), Some(Top), "the boundary is top");
        assert_eq!(at(2000.0), Some(Top));
        // Beyond the lift's range it is still the nearer end.
        assert_eq!(at(500.0), Some(Bottom));
        assert_eq!(at(9000.0), Some(Top));
    }

    #[test]
    fn a_station_with_no_elevation_or_a_zero_one_has_no_position() {
        assert_eq!(infer_station_position(None, Some(&LIFT)), None);
        // Upstream tests the elevation for truthiness, so sea level counts as none.
        assert_eq!(infer_station_position(Some(0.0), Some(&[0.0, 100.0])), None);
        assert_eq!(infer_station_position(Some(f64::NAN), Some(&LIFT)), None);
    }

    #[test]
    fn a_lift_needs_two_elevations_to_have_a_range() {
        assert_eq!(infer_station_position(Some(1500.0), None), None);
        assert_eq!(infer_station_position(Some(1500.0), Some(&[])), None);
        assert_eq!(infer_station_position(Some(1500.0), Some(&[1500.0])), None);
        // Two equal elevations are a range of zero: everything at it is bottom.
        assert_eq!(
            infer_station_position(Some(1500.0), Some(&[1500.0, 1500.0])),
            Some(Bottom)
        );
    }

    #[test]
    fn a_descending_lift_has_the_same_range() {
        assert_eq!(
            infer_station_position(Some(1900.0), Some(&[2000.0, 1500.0, 1000.0])),
            Some(Top)
        );
    }
}

#[cfg(test)]
mod test_counters {
    use std::cell::Cell;

    #[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
    pub struct Counts {
        pub within_m: usize,
        pub covered_by: usize,
        pub intersects: usize,
        pub prepare_source: usize,
    }

    thread_local! {
        static WITHIN_M: Cell<usize> = const { Cell::new(0) };
        static COVERED_BY: Cell<usize> = const { Cell::new(0) };
        static INTERSECTS: Cell<usize> = const { Cell::new(0) };
        static PREPARE_SOURCE: Cell<usize> = const { Cell::new(0) };
    }

    pub fn reset() {
        WITHIN_M.with(|c| c.set(0));
        COVERED_BY.with(|c| c.set(0));
        INTERSECTS.with(|c| c.set(0));
        PREPARE_SOURCE.with(|c| c.set(0));
    }

    pub fn snapshot() -> Counts {
        Counts {
            within_m: WITHIN_M.with(Cell::get),
            covered_by: COVERED_BY.with(Cell::get),
            intersects: INTERSECTS.with(Cell::get),
            prepare_source: PREPARE_SOURCE.with(Cell::get),
        }
    }

    pub fn record_within_m() {
        WITHIN_M.with(|c| c.set(c.get() + 1));
    }

    pub fn record_covered_by() {
        COVERED_BY.with(|c| c.set(c.get() + 1));
    }

    pub fn record_intersects() {
        INTERSECTS.with(|c| c.set(c.get() + 1));
    }

    pub fn record_prepare_source() {
        PREPARE_SOURCE.with(|c| c.set(c.get() + 1));
    }
}

#[cfg(test)]
mod find_nearby_tests {
    use super::*;
    use openskidata_format::run::RunProperties;
    use openskidata_format::ski_area::{SkiAreaProperties, SkiAreaSummaryProperties};
    use openskidata_format::{RunDifficultyConvention, RunUse};

    fn make_run(
        id: &str,
        lng: f64,
        lat: f64,
        uses: Vec<RunUse>,
        site_ski_areas: Vec<String>,
    ) -> RunIn {
        let geometry = Geometry::LineString(vec![[lng, lat], [lng + 0.001, lat + 0.001]]);
        let viewport_hint = hint_for(&[(&geometry, None)]);
        RunIn {
            geometry,
            elevations: None,
            properties: RunProperties {
                feature_type: FeatureType::Run,
                id: id.to_owned(),
                name: None,
                uses,
                description: None,
                reference: None,
                status: Status::Operating,
                difficulty: None,
                difficulty_convention: RunDifficultyConvention::Europe,
                oneway: None,
                lit: None,
                gladed: None,
                patrolled: None,
                snowmaking: None,
                snowfarming: None,
                tunnel: None,
                grooming: None,
                elevation_profile: None,
                ski_areas: Vec::new(),
                sources: Vec::new(),
                websites: Vec::new(),
                wikidata_id: None,
                places: Vec::new(),
                viewport_hint,
            },
            site_ski_areas,
        }
    }

    fn make_ski_area(id: &str, geometry: Geometry) -> SkiAreaIn {
        let viewport_hint = hint_for(&[(&geometry, None)]);
        SkiAreaIn {
            geometry,
            properties: SkiAreaProperties {
                summary: SkiAreaSummaryProperties {
                    feature_type: FeatureType::SkiArea,
                    id: id.to_owned(),
                    name: Some(id.to_owned()),
                    activities: vec![SkiAreaActivity::Downhill],
                    status: Some(Status::Operating),
                },
                sources: vec![Source {
                    source_type: SourceType::Openstreetmap,
                    id: id.to_owned(),
                }],
                statistics: None,
                run_convention: RunDifficultyConvention::Europe,
                websites: Vec::new(),
                wikidata_id: None,
                places: Vec::new(),
                viewport_hint,
            },
        }
    }

    #[test]
    fn non_spatial_filters_short_circuit_before_spatial_predicates() {
        // Place runs at the exact same coordinates, all failing different non-spatial filters.
        let mut engine = Engine::load(ClusterInput {
            runs: vec![
                // Wrong activity (nordic vs downhill)
                make_run("r-nordic", 10.0, 47.0, vec![RunUse::Nordic], vec![]),
                // Already assigned to another ski area (excluded when exclude_assigned = true)
                make_run(
                    "r-assigned",
                    10.0,
                    47.0,
                    vec![RunUse::Downhill],
                    vec!["other-area".into()],
                ),
                // Already in the querying ski area
                make_run(
                    "r-same-area",
                    10.0,
                    47.0,
                    vec![RunUse::Downhill],
                    vec!["area-1".into()],
                ),
            ],
            ..ClusterInput::default()
        });
        // Mark an additional run as partial match and another as only_in_ski_area_polygon.
        let extra = engine.objects.len();
        engine.insert(Obj {
            key: "r-partial".into(),
            alive: true,
            geometry: Geometry::Point([10.0, 47.0]),
            elevations: None,
            ski_areas: Vec::new(),
            activities: vec![SkiAreaActivity::Downhill],
            is_in_ski_area_polygon: false,
            is_in_ski_area_site: false,
            only_in_ski_area_polygon: false,
            is_partial_ski_area_match: true,
            site_ski_areas: Vec::new(),
            is_basis_for_new_ski_area: false,
            payload: Payload::Run {
                properties: make_run("r-partial", 10.0, 47.0, vec![RunUse::Downhill], vec![])
                    .properties,
                difficulty: None,
                snowmaking: None,
                snowfarming: None,
            },
        });
        engine.insert(Obj {
            key: "r-poly-only".into(),
            alive: true,
            geometry: Geometry::Point([10.0, 47.0]),
            elevations: None,
            ski_areas: Vec::new(),
            activities: vec![SkiAreaActivity::Downhill],
            is_in_ski_area_polygon: false,
            is_in_ski_area_site: false,
            only_in_ski_area_polygon: true,
            is_partial_ski_area_match: false,
            site_ski_areas: Vec::new(),
            is_basis_for_new_ski_area: false,
            payload: Payload::Run {
                properties: make_run("r-poly-only", 10.0, 47.0, vec![RunUse::Downhill], vec![])
                    .properties,
                difficulty: None,
                snowmaking: None,
                snowfarming: None,
            },
        });
        engine.rebuild_index();
        assert!(extra < engine.objects.len());

        let source = Geometry::Point([10.0, 47.0]);
        let ctx = Context {
            id: "area-1".into(),
            activities: vec![SkiAreaActivity::Downhill],
            search_type: SearchType::Intersects,
            search_polygon: None,
            is_fixed_search_area: false,
            exclude_assigned: true,
            exclude_partial_ski_area_matches: true,
            buffer_km: Some(0.5),
        };

        test_counters::reset();
        let found = engine.find_nearby(&[&source], &ctx, &mut HashSet::new());
        let counts = test_counters::snapshot();
        assert!(found.is_empty());
        assert_eq!(
            counts.within_m, 0,
            "ineligible candidates must not invoke within_m"
        );
    }

    #[test]
    fn planar_find_nearby_prepares_each_source_at_most_once() {
        let mut runs = Vec::new();
        for i in 0..25 {
            runs.push(make_run(
                &format!("r-{i:02}"),
                10.001 + (i as f64) * 0.0002,
                47.001 + (i as f64) * 0.0002,
                vec![RunUse::Downhill],
                vec![],
            ));
        }
        let engine = Engine::load(ClusterInput {
            runs,
            ..ClusterInput::default()
        });

        let poly_with_hits = Geometry::Polygon(vec![vec![
            [10.0, 47.0],
            [10.02, 47.0],
            [10.02, 47.02],
            [10.0, 47.02],
            [10.0, 47.0],
        ]]);
        let poly_empty = Geometry::Polygon(vec![vec![
            [11.0, 48.0],
            [11.02, 48.0],
            [11.02, 48.02],
            [11.0, 48.02],
            [11.0, 48.0],
        ]]);

        let ctx = Context {
            id: "area-1".into(),
            activities: vec![SkiAreaActivity::Downhill],
            search_type: SearchType::Contains,
            search_polygon: None,
            is_fixed_search_area: true,
            exclude_assigned: false,
            exclude_partial_ski_area_matches: false,
            buffer_km: None,
        };

        test_counters::reset();
        let found = engine.find_nearby(&[&poly_with_hits, &poly_empty], &ctx, &mut HashSet::new());
        let counts = test_counters::snapshot();
        assert_eq!(found.len(), 25);
        assert_eq!(
            counts.prepare_source, 1,
            "only the source with eligible R-tree hits should be prepared, and only once"
        );
        assert_eq!(counts.covered_by, 25);
    }

    #[test]
    fn dense_multi_source_resort_avoids_quadratic_cross_product() {
        // Build a large resort with M = 100 well-separated 20-vertex member runs (each ~2.2 km
        // apart, > 2 * 500 m so their expanded R-tree envelopes do not overlap), plus one
        // unassigned candidate run within ~55 m of each member run.
        // The old O(M x K) cross-product would evaluate ~M * M / 2 = 5,000+ within_m calls
        // against non-matching sources (plus checking already-assigned members). Per-source
        // pairing with non-spatial filter short-circuiting evaluates only M = 100 calls.
        const M: usize = 100;
        let polyline = |lng: f64, lat: f64| {
            Geometry::LineString(
                (0..20)
                    .map(|k| [lng + (k as f64) * 0.0001, lat + (k as f64) * 0.0001])
                    .collect(),
            )
        };
        let mut runs = Vec::with_capacity(M * 2);
        for i in 0..M {
            let lng = 10.0 + (i as f64) * 0.03; // ~2.2 km spacing at lat 47
            let mut member = make_run(
                &format!("member-{i:03}"),
                lng,
                47.0,
                vec![RunUse::Downhill],
                vec!["mega-resort".into()],
            );
            member.geometry = polyline(lng, 47.0);
            runs.push(member);

            let mut cand = make_run(
                &format!("cand-{i:03}"),
                lng,
                47.0005, // ~55 m north of member-i
                vec![RunUse::Downhill],
                vec![],
            );
            cand.geometry = polyline(lng, 47.0005);
            runs.push(cand);
        }

        let engine = Engine::load(ClusterInput {
            ski_areas: vec![make_ski_area("mega-resort", Geometry::Point([10.0, 47.0]))],
            runs,
            ..ClusterInput::default()
        });

        let ski_area_idx = engine.by_key["mega-resort"];
        let sources = engine.derived_sources(ski_area_idx);
        assert_eq!(sources.len(), M);

        let ctx = Context {
            id: "mega-resort".into(),
            activities: vec![SkiAreaActivity::Downhill],
            search_type: SearchType::Intersects,
            search_polygon: None,
            is_fixed_search_area: false,
            exclude_assigned: true,
            exclude_partial_ski_area_matches: true,
            buffer_km: Some(MAX_DISTANCE_KM),
        };

        test_counters::reset();
        let started = std::time::Instant::now();
        let mut visited = HashSet::new();
        let found = engine.find_nearby(&sources, &ctx, &mut visited);
        let paired_elapsed = started.elapsed();
        let counts = test_counters::snapshot();

        // Compare against the previous cross-product + distance_m <= metres behavior on the same
        // R-tree candidates to verify identical results and measure predicate/time reduction.
        let buffer_m = MAX_DISTANCE_KM * 1000.0;
        let naive_started = std::time::Instant::now();
        let mut naive_candidates = HashSet::new();
        for &source in &sources {
            let env = aabb(spatial::expand(spatial::bbox(source), buffer_m));
            for entry in engine.tree.locate_in_envelope_intersecting(env) {
                naive_candidates.insert(entry.index);
            }
        }
        let mut naive_evals = 0usize;
        let mut naive_found: Vec<usize> = naive_candidates
            .into_iter()
            .filter(|&i| {
                let o = &engine.objects[i];
                if !o.alive || o.is_ski_area() {
                    return false;
                }
                let matched = sources.iter().any(|s| {
                    naive_evals += 1;
                    spatial::distance_m(&o.geometry, s) <= buffer_m
                });
                matched
                    && !o.ski_areas.contains(&ctx.id)
                    && !(ctx.exclude_assigned && !o.ski_areas.is_empty())
            })
            .collect();
        naive_found.sort_by(|&a, &b| engine.objects[a].key.cmp(&engine.objects[b].key));
        let naive_elapsed = naive_started.elapsed();

        eprintln!(
            "dense multi-source resort (M={M}): paired={} evals in {:?} vs naive={} evals in {:?}",
            counts.within_m, paired_elapsed, naive_evals, naive_elapsed
        );

        assert_eq!(found, naive_found);
        assert_eq!(found.len(), M);
        for pair in found.windows(2) {
            assert!(engine.objects[pair[0]].key < engine.objects[pair[1]].key);
        }
        assert_eq!(visited.len(), M);
        assert_eq!(
            counts.within_m, M,
            "expected exactly {M} paired within_m evaluations (not O(M^2)), got {}",
            counts.within_m
        );
        assert!(
            counts.within_m * 10 < naive_evals,
            "expected >10x fewer predicate evaluations: paired={}, naive={}",
            counts.within_m,
            naive_evals
        );
    }
}
