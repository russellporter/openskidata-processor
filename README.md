# OpenSkiData Processor

This is a Rust data pipeline that consumes OpenStreetMap & Skimap.org data and produces GeoJSON, CSV, GeoPackage, and Mapbox Vector Tiles for usage on [OpenSkiMap.org](https://github.com/russellporter/openskimap.org).

Data outputs are available for download at [OpenSkiData.org](https://openskidata.org).

## Installation & Usage

### Docker (Recommended)

**Production:**

```bash
# Build the processor
docker build -t openskidata-processor .

# Run the full pipeline (download + prepare)
docker run --rm -v $(pwd)/data:/app/data openskidata-processor

# Or run individual subcommands
docker run --rm -v $(pwd)/data:/app/data openskidata-processor openskidata download
docker run --rm -v $(pwd)/data:/app/data openskidata-processor openskidata prepare
```

**Development:**

```bash
# Start development container
docker compose up -d

# Run checks and tests
docker compose exec app sh -c "cd rust && cargo test --workspace"
docker compose exec app sh -c "cd rust && cargo clippy --workspace --all-targets -- -D warnings"
docker compose exec app ./run.sh
```

To download data for only a specific area, specify a GeoJSON format bounding box in an environment variable: `BBOX="[-13, -90, 65, 90]"`.

Instead of querying the Overpass API, the OSM input can be read from pre-extracted files: set `OSM_INPUT_DIR` to a directory containing `input_runs.osmjson`, `input_lifts.osmjson`, `input_ski_areas.osmjson`, `input_ski_area_sites.osmjson` and `input_spots.osmjson` in Overpass JSON format, as produced nightly from a planet file by `osm-preprocess`. `OSM_INPUT_DIR` can't be combined with `BBOX`.

`osm-preprocess` also writes `input_lift_station_buildings.osmjson`, the buildings around lift ends and stations. It is optional: the Overpass queries don't fetch it, and without it only stations mapped as an area get a `building`, and no stations are created for lifts that end in a building but have none mapped.

The output is placed in files within the `data` folder. The output location can be overridden by setting `OUTPUT_DIR`.

The GeoPackage file (`openskidata.gpkg`) contains ski areas, runs, lifts, and spots in a single file, making it easy to use with GIS software like QGIS.

For quick development iterations, `./run.sh --skip-download` (or `openskidata prepare`) uses the previously downloaded data.

## Optional Features

### Caching

To speed up subsequent runs of the processor, elevation and geocoding results are cached in an embedded SQLite database (`data/cache.db`, configurable via `CACHE_PATH`).

To migrate an existing legacy PostgreSQL `openskidata_cache` database into `cache.db`:

```bash
openskidata migrate-cache --postgres-url "host=localhost user=openskidata dbname=openskidata_cache" --cache-path data/cache.db
```

### Elevation data

Features will be augmented with elevation data.

The processor supports three types of elevation servers. All types share the following common configuration:

**Common configuration:**

- `ELEVATION_SERVER_URL` - Base URL of the elevation server
- `ELEVATION_SERVER_TYPE` - Server type: `tile`, `racemap`, `tileserver-gl`
- `ELEVATION_SERVER_BATCH_SIZE` - Maximum number of coordinates to batch in a single request (default: 10000)

#### Terrain Tiles

For direct access to terrain tiles (Mapbox Terrain-RGB or Terrarium). The processor fetches and caches tiles locally for better performance.

```bash
ELEVATION_SERVER_URL="https://tiles.mapterhorn.com/{z}/{x}/{y}.webp"
ELEVATION_SERVER_TYPE="tile"
ELEVATION_SERVER_TILE_ENCODING="terrarium" # 'mapbox' or 'terrarium' (default: mapbox)
ELEVATION_SERVER_ZOOM="14,12"              # Comma-separated list of zoom levels to try in order (default: 12)
ELEVATION_TILE_SIZE="512"                  # Tile size in pixels (default: 512)
ELEVATION_TILE_CACHE_DIR="data/tile-cache" # Local cache directory (default: data/tile-cache)
ELEVATION_TILE_CACHE_MAX_TILES="100000"    # Maximum tiles to cache (default: 100000)
ELEVATION_TILE_CONCURRENCY="4"             # Parallel tile downloads (default: 4)
```

#### Racemap

Set `ELEVATION_SERVER_URL` to an endpoint that can receive POST requests in the format of https://github.com/racemap/elevation-service.

```bash
ELEVATION_SERVER_URL="https://elevation.racemap.com/api"
ELEVATION_SERVER_TYPE="racemap"
```

#### Tileserver GL

For elevation data served via [Tileserver GL](https://tileserver.readthedocs.io/en/latest/endpoints.html#source-data) with RGB-encoded elevation tiles:

```bash
ELEVATION_SERVER_URL="https://example.com/data/mydata/elevation"
ELEVATION_SERVER_TYPE="tileserver-gl"
ELEVATION_SERVER_ZOOM="14,12"  # Comma-separated list of zoom levels to try in order (default: 12)
```

### Reverse geocoding

Features will be augmented with country/region/locality information.

The processor supports two geocoding service formats:

**Photon:**

```bash
GEOCODING_SERVER_URL="https://photon.komoot.io/reverse"
GEOCODING_SERVER_TYPE="photon"  # optional, default
```

**geocode-api (Who's On First):**

```bash
GEOCODING_SERVER_URL="http://localhost:3000/reverse"
GEOCODING_SERVER_TYPE="geocode-api"
```

### Mapbox Vector Tiles

Pass `GENERATE_TILES=1` (or `--generate-tiles`) to enable generation of Mapbox Vector Tiles (MVT) output (`openskimap.mbtiles`).

## Issue reporting

Feature requests and bug reports are tracked in the [main project repo](https://github.com/russellporter/openskimap.org/issues/).
