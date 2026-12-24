//! Timing and file-size benchmark for `write_geopackage` on a multi-thousand-feature dataset.
//!
//! Run with:
//! `cargo test --release -p osd-out --test gpkg_benchmark -- --ignored --nocapture`

use openskidata_format::lift::LiftProperties;
use openskidata_format::run::RunProperties;
use openskidata_format::ski_area::SkiAreaProperties;
use openskidata_format::spot::SpotProperties;
use osd_cluster::engine::Feature;
use osd_osm::element::Geometry;
use osd_out::gpkg::{Layers, write_geopackage};
use rusqlite::Connection;
use serde::Deserialize;
use serde::de::DeserializeOwned;
use serde_json::Value;
use std::time::Instant;

#[derive(Deserialize)]
struct Vectors {
    #[serde(rename = "skiAreas")]
    ski_areas: Vec<Case>,
    runs: Vec<Case>,
    lifts: Vec<Case>,
    spots: Vec<Case>,
}

#[derive(Deserialize)]
struct Case {
    feature: Value,
}

fn props<P: DeserializeOwned>(cases: &[Case]) -> Vec<P> {
    cases
        .iter()
        .map(|c| serde_json::from_value(c.feature["properties"].clone()).unwrap())
        .collect()
}

struct Dataset {
    ski_areas: Vec<Feature<SkiAreaProperties>>,
    lifts: Vec<Feature<LiftProperties>>,
    runs: Vec<Feature<RunProperties>>,
    spots: Vec<Feature<SpotProperties>>,
}

fn build_dataset() -> Dataset {
    let vectors: Vectors = serde_json::from_str(include_str!("output_vectors.json")).unwrap();
    let ski_area_props: Vec<SkiAreaProperties> = props(&vectors.ski_areas);
    let lift_props: Vec<LiftProperties> = props(&vectors.lifts);
    let run_props: Vec<RunProperties> = props(&vectors.runs);
    let spot_props: Vec<SpotProperties> = props(&vectors.spots);

    // 1,000 ski areas (mix of points, polygons, multipolygons)
    let ski_areas: Vec<Feature<SkiAreaProperties>> = (0..1_000)
        .map(|i| {
            let mut p = ski_area_props[i % ski_area_props.len()].clone();
            p.summary.id = format!("ski-bench-{i}");
            let lon = -120.0 + (i % 100) as f64 * 0.25;
            let lat = 40.0 + (i / 100) as f64 * 0.25;
            let geometry = match i % 3 {
                0 => Geometry::Point([lon, lat]),
                1 => Geometry::Polygon(vec![vec![
                    [lon, lat],
                    [lon + 0.05, lat],
                    [lon + 0.05, lat + 0.05],
                    [lon, lat + 0.05],
                    [lon, lat],
                ]]),
                _ => Geometry::MultiPolygon(vec![
                    vec![vec![
                        [lon, lat],
                        [lon + 0.02, lat],
                        [lon + 0.02, lat + 0.02],
                        [lon, lat + 0.02],
                        [lon, lat],
                    ]],
                    vec![vec![
                        [lon + 0.03, lat + 0.03],
                        [lon + 0.05, lat + 0.03],
                        [lon + 0.05, lat + 0.05],
                        [lon + 0.03, lat + 0.05],
                        [lon + 0.03, lat + 0.03],
                    ]],
                ]),
            };
            Feature {
                geometry,
                elevations: None,
                properties: p,
            }
        })
        .collect();

    // 4,000 lifts (elevated LineStrings with 12 vertices each)
    let lifts: Vec<Feature<LiftProperties>> = (0..4_000)
        .map(|i| {
            let mut p = lift_props[i % lift_props.len()].clone();
            p.id = format!("lift-bench-{i}");
            let lon = -120.0 + (i % 200) as f64 * 0.12;
            let lat = 40.0 + (i / 200) as f64 * 0.12;
            let coords: Vec<[f64; 2]> = (0..12)
                .map(|k| [lon + k as f64 * 0.001, lat + k as f64 * 0.0008])
                .collect();
            let elevs: Vec<f64> = (0..12).map(|k| 1200.0 + k as f64 * 45.0).collect();
            Feature {
                geometry: Geometry::LineString(coords),
                elevations: Some(elevs),
                properties: p,
            }
        })
        .collect();

    // 12,000 runs (mostly 32-vertex elevated LineStrings + some MultiLineStrings and Polygons)
    let runs: Vec<Feature<RunProperties>> = (0..12_000)
        .map(|i| {
            let mut p = run_props[i % run_props.len()].clone();
            p.id = format!("run-bench-{i}");
            let lon = -120.0 + (i % 300) as f64 * 0.08;
            let lat = 40.0 + (i / 300) as f64 * 0.08;
            let (geometry, elevations) = match i % 10 {
                0 => (
                    Geometry::Polygon(vec![vec![
                        [lon, lat],
                        [lon + 0.01, lat],
                        [lon + 0.01, lat + 0.01],
                        [lon, lat + 0.01],
                        [lon, lat],
                    ]]),
                    None,
                ),
                1 => {
                    let a: Vec<[f64; 2]> = (0..16)
                        .map(|k| [lon + k as f64 * 0.0005, lat + k as f64 * 0.0004])
                        .collect();
                    let b: Vec<[f64; 2]> = (0..16)
                        .map(|k| [lon + 0.01 + k as f64 * 0.0005, lat + k as f64 * 0.0004])
                        .collect();
                    let elevs: Vec<f64> = (0..32).map(|k| 1500.0 + k as f64 * 20.0).collect();
                    (Geometry::MultiLineString(vec![a, b]), Some(elevs))
                }
                _ => {
                    let coords: Vec<[f64; 2]> = (0..32)
                        .map(|k| [lon + k as f64 * 0.0005, lat + k as f64 * 0.0003])
                        .collect();
                    let elevs: Vec<f64> = (0..32).map(|k| 1400.0 + k as f64 * 25.0).collect();
                    (Geometry::LineString(coords), Some(elevs))
                }
            };
            Feature {
                geometry,
                elevations,
                properties: p,
            }
        })
        .collect();

    // 3,000 spots (Points)
    let spots: Vec<Feature<SpotProperties>> = (0..3_000)
        .map(|i| {
            let mut p = spot_props[i % spot_props.len()].clone();
            p.base.id = format!("spot-bench-{i}");
            let lon = -120.0 + (i % 150) as f64 * 0.16;
            let lat = 40.0 + (i / 150) as f64 * 0.16;
            Feature {
                geometry: Geometry::Point([lon, lat]),
                elevations: None,
                properties: p,
            }
        })
        .collect();

    Dataset {
        ski_areas,
        lifts,
        runs,
        spots,
    }
}

#[test]
#[ignore = "performance benchmark; run with --release -- --ignored --nocapture"]
fn benchmark_write_geopackage() {
    let dataset = build_dataset();
    let total =
        dataset.ski_areas.len() + dataset.lifts.len() + dataset.runs.len() + dataset.spots.len();
    let layers = Layers {
        ski_areas: &dataset.ski_areas,
        lifts: &dataset.lifts,
        runs: &dataset.runs,
        spots: &dataset.spots,
    };
    let path = std::env::temp_dir().join(format!("osd-gpkg-bench-{}.gpkg", std::process::id()));

    // Warmup
    write_geopackage(&path, &layers).unwrap();

    let mut durations_ms = Vec::new();
    for _ in 0..5 {
        let start = Instant::now();
        write_geopackage(&path, &layers).unwrap();
        durations_ms.push(start.elapsed().as_secs_f64() * 1000.0);
    }

    let size_bytes = std::fs::metadata(&path).unwrap().len();
    let db = Connection::open(&path).unwrap();
    let freelist_count: i64 = db
        .pragma_query_value(None, "freelist_count", |r| r.get(0))
        .unwrap();
    drop(db);
    let _ = std::fs::remove_file(&path);

    durations_ms.sort_by(|a, b| a.total_cmp(b));
    let median_ms = durations_ms[durations_ms.len() / 2];
    let mean_ms = durations_ms.iter().sum::<f64>() / durations_ms.len() as f64;
    println!(
        "write_geopackage ({total} features): median={median_ms:.2}ms mean={mean_ms:.2}ms runs={durations_ms:?} size={size_bytes} bytes freelist_count={freelist_count}"
    );
    assert_eq!(freelist_count, 0);
}
