# OpenSkiData Processor Guidelines

## Rust Workspace (`rust/`)

This repository is a Cargo workspace (`rust/`) that builds the `openskidata` CLI binary (`osd-cli`).

### Build & Test Commands

Run inside `rust/` (or via `docker compose exec app sh -c "cd rust && ..."`):

- Check: `cargo check --workspace --all-targets`
- Lint: `cargo clippy --workspace --all-targets -- -D warnings`
- Format: `cargo fmt --all`
- Test: `cargo test --workspace` (the `osd-cache` Postgres migration tests require a local PostgreSQL server via `POSTGRES_USER` / `POSTGRES_PASSWORD` or `OSD_TEST_POSTGRES`)
- Build release binary: `cargo build --release -p osd-cli`
- Run processor: `./run.sh` (or `openskidata run`)

Run processing with a small BBOX for testing:

```bash
BBOX=[132.34,34.78,132.40,34.84] ./run.sh
```

Use a larger BBOX to test performance implications of a change:

```bash
BBOX=[-125,49,-115,52] ./run.sh
```

### Architecture Notes

- Crate-level module docs carry the reasoning for non-obvious design decisions (especially in `osd-cluster` and `osd-normalize`). Read them before changing those algorithms; several look like they can be simplified and cannot.
- Elevation and reverse-geocoding results are cached in an embedded SQLite database (`data/cache.db`, configurable via `CACHE_PATH`).
- Production container images (`Dockerfile` target `production`) contain only `openskidata`, `tippecanoe`, `tile-join`, and their shared libraries (`libgeos`, `libsqlite3`, `zlib`).
