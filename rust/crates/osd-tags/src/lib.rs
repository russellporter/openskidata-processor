//! OSM tags to domain model.
//!
//! Replaces: `src/transforms/RunFormatter.ts`, `LiftFormatter.ts`,
//! `SkiAreaFormatter.ts`, `SpotFormatter.ts`, `OSMTransforms.ts`, `Status.ts`,
//! `SkiAreaSiteProvider.ts`.
//!
//! # Port this mechanically
//!
//! This is roughly 5k LOC of hard-won domain knowledge — lifecycle tag prefixes
//! (`disused:`, `abandoned:`, `proposed:`, `planned:`, `construction:`), grooming
//! defaults derived from difficulty, oneway defaults per run use, name/ref fallbacks
//! between `piste:*` and plain tags — and it carries the heaviest test coverage in the
//! repository. Port it against the extracted fixtures and resist improving it here;
//! behaviour changes in this layer are indistinguishable from porting bugs.

pub mod building;
pub mod js_number;
pub mod lift;
pub mod osm;
pub mod run;
pub mod site;
pub mod ski_area;
pub mod spot;
pub mod status;

pub use status::{
    LIFECYCLE_STATES, StatusAndValue, Tags, UNSUPPORTED_STATES, lifecycle_prefix, status_and_value,
};
