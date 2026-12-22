//! The elevation loader against the real `ElevationProcessor`
//! (`rust/codegen/generate-elevation-loader-vectors.mjs`): geometries given elevations by a
//! Racemap-style server whose answer is a function of the one-metre geohash cell, at three batch
//! sizes, each run twice -- the second time with a new loader reading what the first cached, as
//! 32-bit floats.

use osd_cache::CacheStore;
use osd_cache::geohash;
use osd_enrich::elevation::{ElevationLoader, RacemapSource, geometry_elevations};
use osd_osm::element::{Geometry, Position};
use serde::Deserialize;
use serde_json::Value;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::Duration;

mod support;
use support::Server;

#[derive(Deserialize)]
struct Vectors {
    geometries: Vec<Value>,
    runs: Vec<Run>,
}

#[derive(Deserialize)]
struct Run {
    #[serde(rename = "batchSize")]
    batch_size: usize,
    passes: Vec<Pass>,
}

#[derive(Deserialize)]
struct Pass {
    results: Vec<Outcome>,
    /// How many coordinates the server was asked about in all.
    requested: usize,
}

#[derive(Deserialize)]
struct Outcome {
    z: Option<Vec<f64>>,
    error: Option<String>,
}

fn positions(v: &Value) -> Vec<Position> {
    v.as_array()
        .unwrap()
        .iter()
        .map(|p| [p[0].as_f64().unwrap(), p[1].as_f64().unwrap()])
        .collect()
}

fn rings(v: &Value) -> Vec<Vec<Position>> {
    v.as_array().unwrap().iter().map(positions).collect()
}

fn geometry(v: &Value) -> Geometry {
    let c = &v["coordinates"];
    match v["type"].as_str().unwrap() {
        "Point" => Geometry::Point([c[0].as_f64().unwrap(), c[1].as_f64().unwrap()]),
        "LineString" => Geometry::LineString(positions(c)),
        "MultiLineString" => Geometry::MultiLineString(rings(c)),
        "Polygon" => Geometry::Polygon(rings(c)),
        "MultiPolygon" => Geometry::MultiPolygon(c.as_array().unwrap().iter().map(rings).collect()),
        other => panic!("unexpected {other}"),
    }
}

/// `height` of the generator: `None` for no data, `Err` for a server failure.
fn height(h: u64) -> Result<Option<f64>, ()> {
    if h.is_multiple_of(797) {
        return Err(());
    }
    if h.is_multiple_of(211) {
        return Ok(None);
    }
    let mut value = ((h % 3000) as f64 - 400.0)
        + ((h / 128) % 10) as f64 / 10.0
        + ((h / 2048) % 7) as f64 * 0.013;
    if (h / 16384).is_multiple_of(4) {
        value += 0.0499999;
    }
    Ok(Some(value))
}

/// The server, and a count of the coordinates it has been asked about.
fn start_server() -> (Server, Arc<AtomicUsize>) {
    let asked = Arc::new(AtomicUsize::new(0));
    let counter = asked.clone();
    let server = Server::start_with_body(Duration::ZERO, move |_, _, body| {
        let coordinates: Vec<[f64; 2]> = serde_json::from_str(body).unwrap();
        counter.fetch_add(coordinates.len(), Ordering::SeqCst);
        let mut heights: Vec<Option<f64>> = Vec::new();
        for [lat, lng] in coordinates {
            match height(geohash::encode(lat, lng, 10)) {
                Ok(h) => heights.push(h),
                Err(()) => return (500, "{}".into()),
            }
        }
        (200, serde_json::to_string(&heights).unwrap())
    });
    (server, asked)
}

#[test]
fn every_recorded_elevation_lookup_is_reproduced() {
    let vectors: Vectors =
        serde_json::from_str(include_str!("elevation_loader_vectors.json")).unwrap();
    assert_eq!(vectors.runs.len(), 3);
    let geometries: Vec<Geometry> = vectors.geometries.iter().map(geometry).collect();

    let mut compared = 0;
    for run in &vectors.runs {
        let (server, asked) = start_server();
        let source = RacemapSource::new(server.url.clone());
        let cache = CacheStore::open_in_memory().unwrap();
        for (n, pass) in run.passes.iter().enumerate() {
            // A new loader each pass, the same cache.
            let loader = ElevationLoader::new(&source, &cache, run.batch_size);
            let before = asked.load(Ordering::SeqCst);
            for (i, (geometry, want)) in geometries.iter().zip(&pass.results).enumerate() {
                let got = geometry_elevations(&loader, geometry);
                let context = format!("batch {} pass {} geometry {i}", run.batch_size, n + 1);
                match (&got, &want.z, &want.error) {
                    (Ok(z), Some(want), _) => {
                        assert_eq!(z, want, "{context}");
                        compared += z.len();
                    }
                    (Err(error), _, Some(want)) => assert_eq!(error, want, "{context}"),
                    _ => panic!(
                        "{context}: got {got:?}, expected {:?} {:?}",
                        want.z, want.error
                    ),
                }
            }
            // What the server was asked is part of the behaviour: a cached "no data" is not
            // asked again, a failed batch is.
            assert_eq!(
                asked.load(Ordering::SeqCst) - before,
                pass.requested,
                "batch {} pass {}: coordinates asked of the server",
                run.batch_size,
                n + 1
            );
        }
    }
    assert!(compared > 15_000, "{compared}");
}

#[test]
fn preload_elevations_batches_deduplicates_and_isolates_failures() {
    use osd_enrich::elevation::{ElevationSource, Lookup};
    use std::sync::Mutex;

    struct ScriptedSource {
        poison_cell: u64,
        batches: Mutex<Vec<Vec<u64>>>,
    }

    impl ElevationSource for ScriptedSource {
        fn fetch(&self, coordinates: &[[f64; 2]]) -> Result<Vec<Lookup>, String> {
            let cells: Vec<u64> = coordinates
                .iter()
                .map(|&[lat, lng]| geohash::encode(lat, lng, 10))
                .collect();
            self.batches.lock().unwrap().push(cells.clone());
            if cells.contains(&self.poison_cell) {
                return Err("chunk failure".to_owned());
            }
            Ok(cells
                .iter()
                .map(|&cell| Ok(Some(1000.0 + (cell % 500) as f64)))
                .collect())
        }
    }

    // 5 distinct coordinates (with duplicates interleaved) at batch_size = 2 => 3 chunks:
    // chunk 0: [p0, p1] (ok)
    // chunk 1: [p2, p3] (p2 is poisoned => whole chunk fails, neither p2 nor p3 cached/memoized)
    // chunk 2: [p4]     (ok despite chunk 1 failing)
    let p0 = [7.000, 46.000];
    let p1 = [7.001, 46.000];
    let p2 = [7.002, 46.000];
    let p3 = [7.003, 46.000];
    let p4 = [7.004, 46.000];
    let c0 = geohash::encode(p0[1], p0[0], 10);
    let c1 = geohash::encode(p1[1], p1[0], 10);
    let c2 = geohash::encode(p2[1], p2[0], 10);
    let c3 = geohash::encode(p3[1], p3[0], 10);
    let c4 = geohash::encode(p4[1], p4[0], 10);

    let source = ScriptedSource {
        poison_cell: c2,
        batches: Mutex::new(Vec::new()),
    };
    let cache = CacheStore::open_in_memory().unwrap();
    let loader = ElevationLoader::new(&source, &cache, 2);

    loader.preload_elevations(&[p0, p1, p0, p2, p3, p1, p4, p4]);

    {
        let batches = source.batches.lock().unwrap();
        assert_eq!(
            *batches,
            vec![vec![c0, c1], vec![c2, c3], vec![c4]],
            "cells must be deduplicated in first-seen order and chunked by batch_size"
        );
    }

    // Chunk 0 and Chunk 2 are memoized: loading them issues zero extra fetches.
    assert!(loader.load_elevations(&[p0, p1, p4]).is_ok());
    assert_eq!(source.batches.lock().unwrap().len(), 3);

    // Chunk 1 failed: p3 was neither cached nor memoized, so loading p3 alone succeeds via retry.
    assert!(
        cache.get_elevation_many(&[c2, c3], 0, 0).unwrap() == vec![None, None],
        "failed chunk cells must not be cached"
    );
    assert!(loader.load_elevations(&[p3]).is_ok());
    assert_eq!(source.batches.lock().unwrap().len(), 4);
    assert_eq!(source.batches.lock().unwrap()[3], vec![c3]);
}

#[test]
fn a_lookup_that_failed_in_a_preload_is_asked_for_again() {
    use osd_enrich::elevation::{ElevationSource, Lookup};
    use std::sync::atomic::{AtomicUsize, Ordering};

    // The first request fails point by point, as a terrain tile or tileserver-gl error does.
    struct FailsOnce(AtomicUsize);
    impl ElevationSource for FailsOnce {
        fn fetch(&self, coordinates: &[[f64; 2]]) -> Result<Vec<Lookup>, String> {
            let failing = self.0.fetch_add(1, Ordering::Relaxed) == 0;
            Ok(coordinates
                .iter()
                .map(|_| {
                    if failing {
                        Err("HTTP 503".to_owned())
                    } else {
                        Ok(Some(1000.0))
                    }
                })
                .collect())
        }
    }

    let source = FailsOnce(AtomicUsize::new(0));
    let cache = CacheStore::open_in_memory().unwrap();
    let loader = ElevationLoader::new(&source, &cache, 100);
    let points = [[7.0, 46.0], [7.1, 46.0]];
    loader.preload_elevations(&points);
    assert_eq!(loader.load_elevations(&points), Ok(vec![1000.0, 1000.0]));
}
