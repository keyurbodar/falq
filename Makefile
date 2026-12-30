SHELL := /bin/bash

.PHONY: all check build test clippy fmt clean

all: clippy test

check:
	cargo check --workspace --all-targets

build:
	cargo build --workspace

release:
	cargo build --workspace --release

test:
	cargo test --workspace

clippy:
	cargo clippy --workspace --all-targets -- -D warnings

fmt:
	cargo fmt --all -- --check

clean:
	cargo clean
