SHELL := /bin/bash

.PHONY: all check build test clippy fmt clean verify

all: clippy test

verify:
	cargo run -p falq-audit
	cargo clippy --workspace --all-targets -- -D warnings
	cargo test --workspace
	@SCRATCH="/home/ubuntu/.t3/userdata/providers/antigravity/ac0a3dfd6dddb20962cecff6ee5fe65e19d3923be20e52c5ab52ff877f7e4c32/antigravity-acp/brain/733f4239-d118-494c-93ce-8afbf078f9fa/scratch"; \
	PATH="$$HOME/.bun/bin:$$PATH" bun "$$SCRATCH/verify_all_commands.ts" && \
	PATH="$$HOME/.bun/bin:$$PATH" bun "$$SCRATCH/verify_all_ws_rpcs.ts" && \
	PATH="$$HOME/.bun/bin:$$PATH" bun "$$SCRATCH/verify_behaviors.ts" && \
	PATH="$$HOME/.bun/bin:$$PATH" bun "$$SCRATCH/audit_all_routes.ts" && \
	PATH="$$HOME/.bun/bin:$$PATH" bun "$$SCRATCH/verify_browser_e2e.ts"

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
