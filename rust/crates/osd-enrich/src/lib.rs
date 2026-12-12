//! Elevation and reverse geocoding enrichment.
//!
//! Replaces: `src/transforms/Elevation.ts`, `src/transforms/elevation/*`,
//! `src/transforms/Geocoder.ts`.

pub mod collation;
pub mod elevation;
pub mod geocode;
pub mod http_geocoder;
pub mod places;
pub mod terrain;
