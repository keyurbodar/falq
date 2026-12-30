//! Release-mode Stage 1 Kernel microbenchmark suite.
//! Run with: `cargo test -p falq-durable --test kernel_bench --release -- --ignored --nocapture`

#![allow(clippy::unwrap_used, clippy::expect_used)]

use std::sync::Arc;
use std::time::Instant;

use falq_durable::{Kernel, ReplayPolicy, StartRunParams};
use falq_realtime::{Hub, decode_packed_frame, encode_packed_frame, EventFrame};
use falq_store::{Store, StoreOptions};

#[tokio::test]
#[ignore = "run explicitly with --release -- --ignored --nocapture"]
async fn stage1_kernel_benchmarks() {
    let dir = tempfile::tempdir().unwrap();
    let store = Store::open(StoreOptions {
        data_dir: Some(dir.path().to_path_buf()),
        ..Default::default()
    })
    .unwrap();
    let kernel = Kernel::new(Arc::clone(&store));

    // 1. Group Commit WAL concurrent writes (2,000 writes across 64 concurrent tasks on real disk).
    let n_writes = 2_000usize;
    let t0 = Instant::now();
    let mut set = tokio::task::JoinSet::new();
    for i in 0..n_writes {
        let s = Arc::clone(&store);
        set.spawn(async move {
            let key = format!("bench_key_{i}");
            s.write(move |conn| {
                let mut stmt = conn.prepare_cached(
                    "INSERT INTO durable_early_signals (signal_key, payload_json, created_at_ms, expires_at_ms)
                     VALUES (?1, '{}', 1, 9999999999999)",
                )?;
                stmt.execute([&key])?;
                Ok(())
            })
            .await
            .unwrap();
        });
    }
    while set.join_next().await.is_some() {}
    let dt_writes = t0.elapsed();
    let writes_per_sec = n_writes as f64 / dt_writes.as_secs_f64();

    // 2. Concurrent WAL reads across 4 reader connections (10,000 reads).
    let n_reads = 10_000usize;
    let t1 = Instant::now();
    let mut rset = tokio::task::JoinSet::new();
    for i in 0..n_reads {
        let s = Arc::clone(&store);
        let key = format!("bench_key_{}", i % n_writes);
        rset.spawn(async move {
            let _: String = s
                .read(move |conn| {
                    let mut stmt = conn.prepare_cached(
                        "SELECT payload_json FROM durable_early_signals WHERE signal_key = ?1",
                    )?;
                    Ok(stmt.query_row([&key], |r| r.get(0))?)
                })
                .await
                .unwrap();
        });
    }
    while rset.join_next().await.is_some() {}
    let dt_reads = t1.elapsed();
    let reads_per_sec = n_reads as f64 / dt_reads.as_secs_f64();

    // 3. DBOS memoized step() replay throughput (5,000 replays).
    let (run_id, _) = kernel
        .start_run(
            StartRunParams::builder()
                .kind("bench".to_owned())
                .object_key("bench:1".to_owned())
                .build(),
        )
        .await
        .unwrap();
    let _: String = kernel
        .step(&run_id, "cached_step", ReplayPolicy::Idempotent, || async {
            Ok("memoized-value".to_owned())
        })
        .await
        .unwrap();
    let n_replays = 5_000usize;
    let t2 = Instant::now();
    for _ in 0..n_replays {
        let v: String = kernel
            .step(&run_id, "cached_step", ReplayPolicy::Idempotent, || async {
                Err("should never execute".to_owned())
            })
            .await
            .unwrap();
        std::hint::black_box(v);
    }
    let dt_replays = t2.elapsed();
    let replays_per_sec = n_replays as f64 / dt_replays.as_secs_f64();

    // 4. SIMD aho-corasick SecretScrubber throughput (50 secrets over 64 KiB payload x 500 = 32 MiB).
    for i in 0..50 {
        store
            .set_secret(&format!("sec_{i}"), &format!("sk-live-secret-token-{i:04}-abcdef"))
            .await
            .unwrap();
    }
    let chunk = "normal log output line with sk-live-secret-token-0025-abcdef inside\n".repeat(1000);
    let n_scrubs = 500usize;
    let total_mb = (chunk.len() * n_scrubs) as f64 / (1024.0 * 1024.0);
    let t3 = Instant::now();
    for _ in 0..n_scrubs {
        let out = store.vault.scrub(&chunk);
        std::hint::black_box(out);
    }
    let dt_scrub = t3.elapsed();
    let scrub_mb_per_sec = total_mb / dt_scrub.as_secs_f64();

    // 5. Hub::publish (sonic-rs) + FPK\x01 binary encode/decode (10,000 events).
    let hub = Hub::new();
    let _sub = hub.subscribe("bench:ch", None, None);
    let n_events = 10_000usize;
    let t4 = Instant::now();
    for i in 0..n_events {
        let (ep, off) = hub
            .publish("bench:ch", "turn.delta", &serde_json::json!({"i": i, "text": "hello"}))
            .unwrap();
        let packed = encode_packed_frame(&EventFrame {
            channel: "bench:ch".to_owned(),
            epoch: ep,
            offset: off,
            event: "turn.delta".to_owned(),
            data: bytes::Bytes::from_static(br#"{"i":1,"text":"hello"}"#),
        });
        let decoded = decode_packed_frame(&packed).unwrap();
        std::hint::black_box(decoded);
    }
    let dt_rt = t4.elapsed();
    let rt_per_sec = n_events as f64 / dt_rt.as_secs_f64();

    println!("\n=== FALQ STAGE 1 RUST KERNEL BENCHMARKS (RELEASE) ===");
    println!("1. Group Commit WAL writes (disk):   {writes_per_sec:>10.0} writes/sec ({n_writes} in {dt_writes:.2?})");
    println!("2. Concurrent WAL reads (4 readers): {reads_per_sec:>10.0} reads/sec  ({n_reads} in {dt_reads:.2?})");
    println!("3. DBOS memoized step() replays:     {replays_per_sec:>10.0} steps/sec  ({n_replays} in {dt_replays:.2?})");
    println!("4. SIMD aho-corasick Vault scrub:    {scrub_mb_per_sec:>10.1} MiB/sec    ({total_mb:.1} MiB / 50 secrets in {dt_scrub:.2?})");
    println!("5. Hub publish + FPK\\x01 roundtrip:  {rt_per_sec:>10.0} frames/sec ({n_events} in {dt_rt:.2?})");
    println!("=====================================================\n");
}
