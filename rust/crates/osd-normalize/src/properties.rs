//! Merging and comparing run properties.
//!
//! Replaces `src/transforms/normalization/RunJoining.ts`.
//!
//! When pieces of a run are put back together, or two ways describing the same piste are
//! combined, their properties must be reconciled field by field. The rules are upstream's
//! and are easy to get subtly wrong -- which side wins a tie, whether `null` outranks
//! `false` -- so they are checked against recorded output of the real implementation
//! (`tests/merge_vectors.json`), not against expectations written here.

use openskidata_format::elevation_profile::ElevationProfile;
use openskidata_format::place::Place;
use openskidata_format::ski_area::{SkiAreaGeometry, SkiAreaSummary, SkiAreaSummaryProperties};
use openskidata_format::source::Source;
use openskidata_format::spot::FeatureTag;
use openskidata_format::viewport_hint::ViewportHint;
use openskidata_format::{
    FeatureType, RunDifficulty, RunDifficultyConvention, RunGrooming, RunUse, Status,
    run::RunProperties,
};
use osd_tags::js_number::trim;
use std::collections::HashSet;
use std::hash::{Hash, Hasher};

/// Top-level keys that take no part in deciding whether two segments are the same run.
const IGNORED_FOR_COMPARISON: &[&str] = &[
    "id",
    "sources",
    "skiAreas",
    "elevationProfile",
    "places",
    "viewportHint",
];

/// A canonical string that is equal for two properties exactly when upstream's
/// `isPartOfSameRun` considers them the same run.
///
/// Upstream deep-compares the properties minus [`IGNORED_FOR_COMPARISON`]. Doing that for
/// every candidate at every endpoint was a measured cost, so each run is reduced to this
/// key once and candidates are compared as keys. The serialization is sorted by key, so
/// the result does not depend on property order -- which is not part of what "same run"
/// means.
pub fn comparison_key(properties: &RunProperties) -> String {
    let mut value = serde_json::to_value(properties).expect("run properties serialize");
    if let Some(object) = value.as_object_mut() {
        for key in IGNORED_FOR_COMPARISON {
            object.remove(*key);
        }
    }
    value.to_string()
}

/// A canonical string for deep equality of the complete properties.
///
/// The merge step compares whole property sets (including the id and viewport hint) to
/// decide whether two arcs belong to the same group of runs, so runs that came from one
/// source feature must compare equal and different ones must not.
pub fn identity_key(properties: &RunProperties) -> String {
    serde_json::to_value(properties)
        .expect("run properties serialize")
        .to_string()
}

/// Borrowed typed key covering the 18 non-ignored fields of [`RunProperties`] that decide
/// whether two segments belong to the same run.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct ComparisonKey<'a> {
    feature_type: FeatureType,
    uses: &'a [RunUse],
    name: Option<&'a str>,
    reference: Option<&'a str>,
    status: Status,
    description: Option<&'a str>,
    difficulty: Option<RunDifficulty>,
    difficulty_convention: RunDifficultyConvention,
    oneway: Option<bool>,
    lit: Option<bool>,
    gladed: Option<bool>,
    patrolled: Option<bool>,
    snowmaking: Option<bool>,
    snowfarming: Option<bool>,
    tunnel: Option<bool>,
    grooming: Option<RunGrooming>,
    websites: &'a [String],
    wikidata_id: Option<&'a str>,
}

impl<'a> ComparisonKey<'a> {
    pub fn new(properties: &'a RunProperties) -> Self {
        let RunProperties {
            feature_type,
            uses,
            id: _,
            name,
            reference,
            status,
            description,
            difficulty,
            difficulty_convention,
            oneway,
            lit,
            gladed,
            patrolled,
            snowmaking,
            snowfarming,
            tunnel,
            grooming,
            ski_areas: _,
            elevation_profile: _,
            sources: _,
            websites,
            wikidata_id,
            places: _,
            viewport_hint: _,
        } = properties;

        Self {
            feature_type: *feature_type,
            uses: uses.as_slice(),
            name: name.as_deref(),
            reference: reference.as_deref(),
            status: *status,
            description: description.as_deref(),
            difficulty: *difficulty,
            difficulty_convention: *difficulty_convention,
            oneway: *oneway,
            lit: *lit,
            gladed: *gladed,
            patrolled: *patrolled,
            snowmaking: *snowmaking,
            snowfarming: *snowfarming,
            tunnel: *tunnel,
            grooming: *grooming,
            websites: websites.as_slice(),
            wikidata_id: wikidata_id.as_deref(),
        }
    }
}

impl<'a> From<&'a RunProperties> for ComparisonKey<'a> {
    fn from(properties: &'a RunProperties) -> Self {
        Self::new(properties)
    }
}

/// Float wrapper with canonical bit equality and hashing: `-0.0` normalizes to `0.0`, and
/// all `NaN` payloads normalize to a single canonical bit pattern.
#[derive(Debug, Clone, Copy)]
struct CanonicalF64(f64);

impl CanonicalF64 {
    fn bits(self) -> u64 {
        if self.0 == 0.0 {
            0.0f64.to_bits()
        } else if self.0.is_nan() {
            f64::NAN.to_bits()
        } else {
            self.0.to_bits()
        }
    }
}

impl PartialEq for CanonicalF64 {
    fn eq(&self, other: &Self) -> bool {
        self.bits() == other.bits()
    }
}

impl Eq for CanonicalF64 {}

impl Hash for CanonicalF64 {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.bits().hash(state);
    }
}

fn eq_f64_slice(left: &[f64], right: &[f64]) -> bool {
    left.len() == right.len()
        && left
            .iter()
            .zip(right)
            .all(|(&a, &b)| CanonicalF64(a) == CanonicalF64(b))
}

fn hash_f64_slice<H: Hasher>(slice: &[f64], state: &mut H) {
    slice.len().hash(state);
    for &value in slice {
        CanonicalF64(value).hash(state);
    }
}

#[derive(Debug, Clone, Copy)]
struct CanonicalViewportHint(ViewportHint);

impl PartialEq for CanonicalViewportHint {
    fn eq(&self, other: &Self) -> bool {
        let ViewportHint {
            center: (lx, ly),
            bearing: lb,
            rotated_width_meters: lw,
            rotated_height_meters: lh,
            min_camera_y: lmin,
        } = self.0;
        let ViewportHint {
            center: (rx, ry),
            bearing: rb,
            rotated_width_meters: rw,
            rotated_height_meters: rh,
            min_camera_y: rmin,
        } = other.0;

        CanonicalF64(lx) == CanonicalF64(rx)
            && CanonicalF64(ly) == CanonicalF64(ry)
            && lb.map(CanonicalF64) == rb.map(CanonicalF64)
            && CanonicalF64(lw) == CanonicalF64(rw)
            && CanonicalF64(lh) == CanonicalF64(rh)
            && CanonicalF64(lmin) == CanonicalF64(rmin)
    }
}

impl Eq for CanonicalViewportHint {}

impl Hash for CanonicalViewportHint {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let ViewportHint {
            center: (x, y),
            bearing,
            rotated_width_meters,
            rotated_height_meters,
            min_camera_y,
        } = self.0;

        CanonicalF64(x).hash(state);
        CanonicalF64(y).hash(state);
        bearing.map(CanonicalF64).hash(state);
        CanonicalF64(rotated_width_meters).hash(state);
        CanonicalF64(rotated_height_meters).hash(state);
        CanonicalF64(min_camera_y).hash(state);
    }
}

#[derive(Debug, Clone, Copy)]
struct CanonicalElevationProfile<'a>(&'a ElevationProfile);

impl PartialEq for CanonicalElevationProfile<'_> {
    fn eq(&self, other: &Self) -> bool {
        let ElevationProfile {
            heights: lh,
            resolution: lr,
            target_resolution: ltr,
        } = self.0;
        let ElevationProfile {
            heights: rh,
            resolution: rr,
            target_resolution: rtr,
        } = other.0;

        eq_f64_slice(lh, rh)
            && CanonicalF64(*lr) == CanonicalF64(*rr)
            && CanonicalF64(*ltr) == CanonicalF64(*rtr)
    }
}

impl Eq for CanonicalElevationProfile<'_> {}

impl Hash for CanonicalElevationProfile<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let ElevationProfile {
            heights,
            resolution,
            target_resolution,
        } = self.0;

        hash_f64_slice(heights, state);
        CanonicalF64(*resolution).hash(state);
        CanonicalF64(*target_resolution).hash(state);
    }
}

fn eq_ski_area_geometry(left: &SkiAreaGeometry, right: &SkiAreaGeometry) -> bool {
    match (left, right) {
        (SkiAreaGeometry::Point { coordinates: a }, SkiAreaGeometry::Point { coordinates: b }) => {
            eq_f64_slice(a, b)
        }
        (
            SkiAreaGeometry::Polygon { coordinates: a },
            SkiAreaGeometry::Polygon { coordinates: b },
        ) => {
            a.len() == b.len()
                && a.iter().zip(b).all(|(ra, rb)| {
                    ra.len() == rb.len() && ra.iter().zip(rb).all(|(pa, pb)| eq_f64_slice(pa, pb))
                })
        }
        (
            SkiAreaGeometry::MultiPolygon { coordinates: a },
            SkiAreaGeometry::MultiPolygon { coordinates: b },
        ) => {
            a.len() == b.len()
                && a.iter().zip(b).all(|(pa, pb)| {
                    pa.len() == pb.len()
                        && pa.iter().zip(pb).all(|(ra, rb)| {
                            ra.len() == rb.len()
                                && ra.iter().zip(rb).all(|(ca, cb)| eq_f64_slice(ca, cb))
                        })
                })
        }
        _ => false,
    }
}

fn hash_ski_area_geometry<H: Hasher>(geometry: &SkiAreaGeometry, state: &mut H) {
    match geometry {
        SkiAreaGeometry::Point { coordinates } => {
            0u8.hash(state);
            hash_f64_slice(coordinates, state);
        }
        SkiAreaGeometry::Polygon { coordinates } => {
            1u8.hash(state);
            coordinates.len().hash(state);
            for ring in coordinates {
                ring.len().hash(state);
                for position in ring {
                    hash_f64_slice(position, state);
                }
            }
        }
        SkiAreaGeometry::MultiPolygon { coordinates } => {
            2u8.hash(state);
            coordinates.len().hash(state);
            for polygon in coordinates {
                polygon.len().hash(state);
                for ring in polygon {
                    ring.len().hash(state);
                    for position in ring {
                        hash_f64_slice(position, state);
                    }
                }
            }
        }
    }
}

#[derive(Debug, Clone, Copy)]
struct CanonicalSkiAreaSummary<'a>(&'a SkiAreaSummary);

impl PartialEq for CanonicalSkiAreaSummary<'_> {
    fn eq(&self, other: &Self) -> bool {
        let SkiAreaSummary {
            feature_tag: lt,
            geometry: lg,
            properties:
                SkiAreaSummaryProperties {
                    feature_type: lft,
                    id: lid,
                    name: lname,
                    activities: lact,
                    status: lstatus,
                },
        } = self.0;
        let SkiAreaSummary {
            feature_tag: rt,
            geometry: rg,
            properties:
                SkiAreaSummaryProperties {
                    feature_type: rft,
                    id: rid,
                    name: rname,
                    activities: ract,
                    status: rstatus,
                },
        } = other.0;

        lt == rt
            && eq_ski_area_geometry(lg, rg)
            && lft == rft
            && lid == rid
            && lname == rname
            && lact == ract
            && lstatus == rstatus
    }
}

impl Eq for CanonicalSkiAreaSummary<'_> {}

impl Hash for CanonicalSkiAreaSummary<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        let SkiAreaSummary {
            feature_tag,
            geometry,
            properties:
                SkiAreaSummaryProperties {
                    feature_type,
                    id,
                    name,
                    activities,
                    status,
                },
        } = self.0;

        match feature_tag {
            FeatureTag::Feature => 0u8.hash(state),
        }
        hash_ski_area_geometry(geometry, state);
        feature_type.hash(state);
        id.hash(state);
        name.hash(state);
        activities.hash(state);
        status.hash(state);
    }
}

#[derive(Debug, Clone, Copy)]
struct CanonicalSkiAreas<'a>(&'a [SkiAreaSummary]);

impl PartialEq for CanonicalSkiAreas<'_> {
    fn eq(&self, other: &Self) -> bool {
        self.0.len() == other.0.len()
            && self
                .0
                .iter()
                .zip(other.0)
                .all(|(a, b)| CanonicalSkiAreaSummary(a) == CanonicalSkiAreaSummary(b))
    }
}

impl Eq for CanonicalSkiAreas<'_> {}

impl Hash for CanonicalSkiAreas<'_> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        self.0.len().hash(state);
        for summary in self.0 {
            CanonicalSkiAreaSummary(summary).hash(state);
        }
    }
}

/// Borrowed typed key covering all 24 fields of [`RunProperties`] for deep equality and
/// hashing without JSON serialization.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash)]
pub struct IdentityKey<'a> {
    comparison: ComparisonKey<'a>,
    id: &'a str,
    ski_areas: CanonicalSkiAreas<'a>,
    elevation_profile: Option<CanonicalElevationProfile<'a>>,
    sources: &'a [Source],
    places: &'a [Place],
    viewport_hint: CanonicalViewportHint,
}

impl<'a> IdentityKey<'a> {
    pub fn new(properties: &'a RunProperties) -> Self {
        let comparison = ComparisonKey::new(properties);
        let RunProperties {
            feature_type: _,
            uses: _,
            id,
            name: _,
            reference: _,
            status: _,
            description: _,
            difficulty: _,
            difficulty_convention: _,
            oneway: _,
            lit: _,
            gladed: _,
            patrolled: _,
            snowmaking: _,
            snowfarming: _,
            tunnel: _,
            grooming: _,
            ski_areas,
            elevation_profile,
            sources,
            websites: _,
            wikidata_id: _,
            places,
            viewport_hint,
        } = properties;

        Self {
            comparison,
            id: id.as_str(),
            ski_areas: CanonicalSkiAreas(ski_areas.as_slice()),
            elevation_profile: elevation_profile.as_ref().map(CanonicalElevationProfile),
            sources: sources.as_slice(),
            places: places.as_slice(),
            viewport_hint: CanonicalViewportHint(*viewport_hint),
        }
    }
}

impl<'a> From<&'a RunProperties> for IdentityKey<'a> {
    fn from(properties: &'a RunProperties) -> Self {
        Self::new(properties)
    }
}

pub fn is_part_of_same_run(left: &RunProperties, right: &RunProperties) -> bool {
    ComparisonKey::from(left) == ComparisonKey::from(right)
}

/// `reduce` with a priority table: the earlier in `order`, the higher the priority.
///
/// Upstream's tie goes to the current value. Every value has a distinct priority, so a tie
/// only ever compares a value with itself and the choice cannot be observed (mutating it
/// is an equivalent mutant).
///
/// # Panics
///
/// If a value is missing from `order`; upstream throws "Missing priority".
fn priority_reduce<T: Copy + PartialEq + std::fmt::Debug>(values: &[T], order: &[T]) -> T {
    let priority = |value: T| -> usize {
        let index = order
            .iter()
            .position(|&candidate| candidate == value)
            .unwrap_or_else(|| panic!("Missing priority for {value:?}"));
        order.len() - index
    };
    values
        .iter()
        .copied()
        .reduce(|previous, current| {
            if priority(previous) > priority(current) {
                previous
            } else {
                current
            }
        })
        .expect("at least one value")
}

fn tri_state(values: &[Option<bool>]) -> Option<bool> {
    priority_reduce(values, &[Some(true), Some(false), None])
}

/// `sanitizeUniqueAndJoin`: trimmed, non-empty, de-duplicated values joined with `", "`.
fn sanitize_unique_and_join(values: &[Option<&str>]) -> Option<String> {
    let mut unique: Vec<&str> = Vec::new();
    for value in values.iter().flatten() {
        let value = trim(value);
        if !value.is_empty() && !unique.contains(&value) {
            unique.push(value);
        }
    }
    (!unique.is_empty()).then(|| unique.join(", "))
}

fn unique_in_order<T: Clone + Eq + std::hash::Hash>(values: impl Iterator<Item = T>) -> Vec<T> {
    let mut seen = HashSet::new();
    values.filter(|value| seen.insert(value.clone())).collect()
}

fn place_key(place: &Place) -> (String, Option<String>, Option<String>) {
    (
        place.iso3166_1_alpha2.clone(),
        place.iso3166_2.clone(),
        place.localized.en.locality.clone(),
    )
}

/// `mergedProperties`.
///
/// # Panics
///
/// If `all` is empty (upstream throws "No input properties").
pub fn merged_properties(all: &[&RunProperties]) -> RunProperties {
    assert!(!all.is_empty(), "No input properties");
    let first = all[0];

    let column = |f: fn(&RunProperties) -> Option<bool>| -> Vec<Option<bool>> {
        all.iter().map(|p| f(p)).collect()
    };

    let difficulties: Vec<Option<RunDifficulty>> = all.iter().map(|p| p.difficulty).collect();
    let difficulty_order = [
        Some(RunDifficulty::Novice),
        Some(RunDifficulty::Easy),
        Some(RunDifficulty::Intermediate),
        Some(RunDifficulty::Advanced),
        Some(RunDifficulty::Expert),
        Some(RunDifficulty::Freeride),
        Some(RunDifficulty::Extreme),
        None,
    ];

    let groomings: Vec<Option<RunGrooming>> = all.iter().map(|p| p.grooming).collect();
    let grooming_order = [
        Some(RunGrooming::ClassicAndSkating),
        Some(RunGrooming::Skating),
        Some(RunGrooming::Classic),
        Some(RunGrooming::Mogul),
        Some(RunGrooming::Scooter),
        Some(RunGrooming::Backcountry),
        None,
    ];

    let statuses: Vec<Status> = all.iter().map(|p| p.status).collect();
    let status_order = [
        Status::Operating,
        Status::Construction,
        Status::Planned,
        Status::Proposed,
        Status::Disused,
        Status::Abandoned,
    ];

    // `accumulated && properties.oneway`, skipping nulls; null only if all are null.
    let oneway = all.iter().fold(None, |accumulated: Option<bool>, p| {
        match (accumulated, p.oneway) {
            (None, oneway) => oneway,
            (accumulated, None) => accumulated,
            (Some(a), Some(b)) => Some(a && b),
        }
    });

    let mut ski_area_ids = HashSet::new();
    let ski_areas = all
        .iter()
        .flat_map(|p| p.ski_areas.iter())
        .filter(|ski_area| ski_area_ids.insert(ski_area.properties.id.clone()))
        .cloned()
        .collect();

    let mut place_keys = HashSet::new();
    let places: Vec<Place> = all
        .iter()
        .flat_map(|p| p.places.iter())
        .filter(|place| place_keys.insert(place_key(place)))
        .cloned()
        .collect();

    let mut source_keys = HashSet::new();
    let sources: Vec<Source> = all
        .iter()
        .flat_map(|p| p.sources.iter())
        .filter(|source| source_keys.insert((source.source_type, source.id.clone())))
        .cloned()
        .collect();

    RunProperties {
        feature_type: FeatureType::Run,
        id: first.id.clone(),
        uses: unique_in_order(all.iter().flat_map(|p| p.uses.iter().copied())),
        name: sanitize_unique_and_join(&all.iter().map(|p| p.name.as_deref()).collect::<Vec<_>>()),
        reference: sanitize_unique_and_join(
            &all.iter()
                .map(|p| p.reference.as_deref())
                .collect::<Vec<_>>(),
        ),
        description: sanitize_unique_and_join(
            &all.iter()
                .map(|p| p.description.as_deref())
                .collect::<Vec<_>>(),
        ),
        difficulty: priority_reduce(&difficulties, &difficulty_order),
        difficulty_convention: first.difficulty_convention,
        status: priority_reduce(&statuses, &status_order),
        oneway,
        lit: tri_state(&column(|p| p.lit)),
        gladed: tri_state(&column(|p| p.gladed)),
        patrolled: tri_state(&column(|p| p.patrolled)),
        snowmaking: tri_state(&column(|p| p.snowmaking)),
        snowfarming: tri_state(&column(|p| p.snowfarming)),
        grooming: priority_reduce(&groomings, &grooming_order),
        tunnel: tri_state(&column(|p| p.tunnel)),
        ski_areas,
        elevation_profile: first.elevation_profile.clone(),
        sources,
        websites: unique_in_order(all.iter().flat_map(|p| p.websites.iter().cloned())),
        // `.find(id => id !== null) || null`: the first non-null wins even when it is the
        // empty string, which `|| null` then turns into null.
        wikidata_id: all
            .iter()
            .find_map(|p| p.wikidata_id.as_ref())
            .filter(|id| !id.is_empty())
            .cloned(),
        places,
        viewport_hint: first.viewport_hint,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use openskidata_format::place::{Localized, LocalizedNames};
    use openskidata_format::{SkiAreaActivity, SourceType};
    use std::collections::hash_map::DefaultHasher;

    fn hash_of<T: Hash>(value: &T) -> u64 {
        let mut hasher = DefaultHasher::new();
        value.hash(&mut hasher);
        hasher.finish()
    }

    fn sample_properties() -> RunProperties {
        RunProperties {
            feature_type: FeatureType::Run,
            uses: vec![RunUse::Downhill],
            id: "run-1".to_string(),
            name: Some("Bluebird".to_string()),
            reference: Some("12".to_string()),
            status: Status::Operating,
            description: Some("Wide cruiser".to_string()),
            difficulty: Some(RunDifficulty::Intermediate),
            difficulty_convention: RunDifficultyConvention::NorthAmerica,
            oneway: Some(true),
            lit: Some(false),
            gladed: Some(false),
            patrolled: Some(true),
            snowmaking: Some(true),
            snowfarming: None,
            tunnel: Some(false),
            grooming: Some(RunGrooming::Classic),
            ski_areas: vec![SkiAreaSummary {
                feature_tag: FeatureTag::Feature,
                geometry: SkiAreaGeometry::Point {
                    coordinates: vec![-106.35, 39.6],
                },
                properties: SkiAreaSummaryProperties {
                    feature_type: FeatureType::SkiArea,
                    id: "area-1".to_string(),
                    name: Some("Vail".to_string()),
                    activities: vec![SkiAreaActivity::Downhill],
                    status: Some(Status::Operating),
                },
            }],
            elevation_profile: Some(ElevationProfile {
                heights: vec![3000.0, 2900.0],
                resolution: 25.0,
                target_resolution: 25.0,
            }),
            sources: vec![Source {
                source_type: SourceType::Openstreetmap,
                id: "way/1".to_string(),
            }],
            websites: vec!["https://example.com".to_string()],
            wikidata_id: Some("Q123".to_string()),
            places: vec![Place {
                iso3166_1_alpha2: "US".to_string(),
                iso3166_2: Some("US-CO".to_string()),
                localized: Localized {
                    en: LocalizedNames {
                        country: "United States".to_string(),
                        region: Some("Colorado".to_string()),
                        locality: Some("Vail".to_string()),
                    },
                },
            }],
            viewport_hint: ViewportHint {
                center: (-106.35, 39.6),
                bearing: Some(45.0),
                rotated_width_meters: 100.0,
                rotated_height_meters: 500.0,
                min_camera_y: -250.0,
            },
        }
    }

    #[test]
    fn comparison_key_ignores_ignored_fields_and_matches_json_key() {
        let base = sample_properties();
        let mut modified_ignored = base.clone();
        modified_ignored.id = "run-2".to_string();
        modified_ignored.sources.push(Source {
            source_type: SourceType::Openstreetmap,
            id: "way/2".to_string(),
        });
        modified_ignored.ski_areas.clear();
        modified_ignored.elevation_profile = None;
        modified_ignored.places.clear();
        modified_ignored.viewport_hint.rotated_width_meters = 999.0;

        assert_eq!(comparison_key(&base), comparison_key(&modified_ignored));
        assert_eq!(
            ComparisonKey::from(&base),
            ComparisonKey::from(&modified_ignored)
        );
        assert_eq!(
            hash_of(&ComparisonKey::from(&base)),
            hash_of(&ComparisonKey::from(&modified_ignored))
        );
        assert!(is_part_of_same_run(&base, &modified_ignored));

        // IdentityKey must distinguish differences in the ignored fields.
        assert_ne!(identity_key(&base), identity_key(&modified_ignored));
        assert_ne!(
            IdentityKey::from(&base),
            IdentityKey::from(&modified_ignored)
        );
    }

    #[test]
    fn comparison_key_and_identity_key_detect_each_field_difference() {
        let base = sample_properties();

        let non_ignored_mutations: Vec<fn(&mut RunProperties)> = vec![
            |p| p.feature_type = FeatureType::Lift,
            |p| p.uses.push(RunUse::Nordic),
            |p| p.name = Some("Other".to_string()),
            |p| p.reference = None,
            |p| p.status = Status::Disused,
            |p| p.description = None,
            |p| p.difficulty = Some(RunDifficulty::Expert),
            |p| p.difficulty_convention = RunDifficultyConvention::Europe,
            |p| p.oneway = Some(false),
            |p| p.lit = Some(true),
            |p| p.gladed = Some(true),
            |p| p.patrolled = Some(false),
            |p| p.snowmaking = Some(false),
            |p| p.snowfarming = Some(true),
            |p| p.tunnel = Some(true),
            |p| p.grooming = Some(RunGrooming::Skating),
            |p| p.websites.push("https://other.example".to_string()),
            |p| p.wikidata_id = Some("Q999".to_string()),
        ];

        for mutate in non_ignored_mutations {
            let mut other = base.clone();
            mutate(&mut other);

            assert_ne!(comparison_key(&base), comparison_key(&other));
            assert_ne!(ComparisonKey::from(&base), ComparisonKey::from(&other));
            assert!(!is_part_of_same_run(&base, &other));

            assert_ne!(identity_key(&base), identity_key(&other));
            assert_ne!(IdentityKey::from(&base), IdentityKey::from(&other));
        }

        let ignored_mutations: Vec<fn(&mut RunProperties)> = vec![
            |p| p.id = "different".to_string(),
            |p| p.sources[0].id = "way/999".to_string(),
            |p| p.ski_areas[0].properties.id = "area-2".to_string(),
            |p| {
                p.ski_areas[0].geometry = SkiAreaGeometry::Polygon {
                    coordinates: vec![vec![vec![0.0, 0.0], vec![1.0, 1.0]]],
                }
            },
            |p| p.elevation_profile.as_mut().unwrap().heights[0] = 3100.0,
            |p| p.places[0].iso3166_1_alpha2 = "CA".to_string(),
            |p| p.viewport_hint.bearing = Some(90.0),
        ];

        for mutate in ignored_mutations {
            let mut other = base.clone();
            mutate(&mut other);

            assert_eq!(comparison_key(&base), comparison_key(&other));
            assert_eq!(ComparisonKey::from(&base), ComparisonKey::from(&other));
            assert_eq!(
                hash_of(&ComparisonKey::from(&base)),
                hash_of(&ComparisonKey::from(&other))
            );

            assert_ne!(identity_key(&base), identity_key(&other));
            assert_ne!(IdentityKey::from(&base), IdentityKey::from(&other));
        }
    }

    #[test]
    fn identity_key_normalizes_negative_zero_and_nan() {
        let mut pos_zero = sample_properties();
        pos_zero.viewport_hint = ViewportHint {
            center: (0.0, 0.0),
            bearing: Some(0.0),
            rotated_width_meters: 0.0,
            rotated_height_meters: 0.0,
            min_camera_y: 0.0,
        };
        pos_zero.elevation_profile = Some(ElevationProfile {
            heights: vec![0.0, 10.0],
            resolution: 0.0,
            target_resolution: 0.0,
        });
        pos_zero.ski_areas[0].geometry = SkiAreaGeometry::MultiPolygon {
            coordinates: vec![vec![vec![vec![0.0, 0.0]]]],
        };

        let mut neg_zero = pos_zero.clone();
        neg_zero.viewport_hint = ViewportHint {
            center: (-0.0, -0.0),
            bearing: Some(-0.0),
            rotated_width_meters: -0.0,
            rotated_height_meters: -0.0,
            min_camera_y: -0.0,
        };
        neg_zero.elevation_profile = Some(ElevationProfile {
            heights: vec![-0.0, 10.0],
            resolution: -0.0,
            target_resolution: -0.0,
        });
        neg_zero.ski_areas[0].geometry = SkiAreaGeometry::MultiPolygon {
            coordinates: vec![vec![vec![vec![-0.0, -0.0]]]],
        };

        assert_eq!(IdentityKey::from(&pos_zero), IdentityKey::from(&neg_zero));
        assert_eq!(
            hash_of(&IdentityKey::from(&pos_zero)),
            hash_of(&IdentityKey::from(&neg_zero))
        );

        // Distinct NaN bit patterns must compare equal and hash identically.
        let nan_a = f64::from_bits(0x7ff8_0000_0000_0001);
        let nan_b = f64::from_bits(0xfff8_0000_0000_0002);
        assert!(nan_a.is_nan() && nan_b.is_nan());

        let mut with_nan_a = sample_properties();
        with_nan_a.viewport_hint.bearing = Some(nan_a);
        with_nan_a.elevation_profile.as_mut().unwrap().heights[0] = nan_a;
        with_nan_a.ski_areas[0].geometry = SkiAreaGeometry::Point {
            coordinates: vec![nan_a, 1.0],
        };

        let mut with_nan_b = sample_properties();
        with_nan_b.viewport_hint.bearing = Some(nan_b);
        with_nan_b.elevation_profile.as_mut().unwrap().heights[0] = nan_b;
        with_nan_b.ski_areas[0].geometry = SkiAreaGeometry::Point {
            coordinates: vec![nan_b, 1.0],
        };

        assert_eq!(
            IdentityKey::from(&with_nan_a),
            IdentityKey::from(&with_nan_b)
        );
        assert_eq!(
            hash_of(&IdentityKey::from(&with_nan_a)),
            hash_of(&IdentityKey::from(&with_nan_b))
        );
    }
}
