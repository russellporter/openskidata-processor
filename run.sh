#!/bin/bash
set -e

MY_DIR="$( cd "$( dirname "${BASH_SOURCE[0]}" )" >/dev/null 2>&1 && pwd )"
cd "$MY_DIR"

if command -v openskidata >/dev/null 2>&1; then
    BIN=openskidata
elif [ -x "$MY_DIR/rust/target/release/openskidata" ]; then
    BIN="$MY_DIR/rust/target/release/openskidata"
else
    echo "Building openskidata..."
    (cd "$MY_DIR/rust" && cargo build --release -p osd-cli)
    BIN="$MY_DIR/rust/target/release/openskidata"
fi

exec "$BIN" run "$@"
