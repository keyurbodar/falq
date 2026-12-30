//! Capability-jailed (`cap-std`) SHA-256 content-addressed blob store with transparent `zstd`.

use std::collections::HashMap;
use std::io::{Read, Write};
use std::path::Path;
use std::sync::Mutex;

use bytes::Bytes;
use cap_std::ambient_authority;
use cap_std::fs::Dir;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

use crate::{StoreError, now_ms};

/// Metadata for a content-addressed blob.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BlobMeta {
    pub id: String,
    pub mime_type: String,
    pub filename: String,
    pub size_bytes: i64,
    pub stored_bytes: i64,
    pub encoding: String,
    pub thread_id: String,
    pub created_at_ms: i64,
}

enum BlobBackend {
    Disk(Dir),
    Memory(Mutex<HashMap<String, Bytes>>),
}

/// Content-addressed blob storage jailed inside a `cap_std::fs::Dir`.
pub struct BlobStore {
    backend: BlobBackend,
}

impl std::fmt::Debug for BlobStore {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("BlobStore").finish()
    }
}

impl BlobStore {
    pub(crate) fn new(data_dir: Option<&Path>) -> Result<Self, StoreError> {
        if let Some(dir) = data_dir {
            let blob_dir = dir.join("blobs");
            std::fs::create_dir_all(blob_dir.join(".tmp"))?;
            let root = Dir::open_ambient_dir(&blob_dir, ambient_authority())?;
            Ok(Self {
                backend: BlobBackend::Disk(root),
            })
        } else {
            Ok(Self {
                backend: BlobBackend::Memory(Mutex::new(HashMap::new())),
            })
        }
    }

    pub(crate) fn write_content(
        &self,
        mime_type: &str,
        filename: &str,
        thread_id: &str,
        data: &[u8],
    ) -> Result<BlobMeta, StoreError> {
        let mut hasher = Sha256::new();
        hasher.update(data);
        let id = hex::encode(hasher.finalize());

        let (payload, encoding) = if data.len() >= 256 && is_compressible_mime(mime_type) {
            let compressed = zstd::bulk::compress(data, 3)?;
            if compressed.len() < data.len() {
                (Bytes::from(compressed), "zstd".to_owned())
            } else {
                (Bytes::copy_from_slice(data), "raw".to_owned())
            }
        } else {
            (Bytes::copy_from_slice(data), "raw".to_owned())
        };

        let stored_bytes = payload.len() as i64;
        match &self.backend {
            BlobBackend::Memory(map) => {
                let mut guard = map
                    .lock()
                    .map_err(|_| StoreError::Invalid("blob mem lock poisoned".to_owned()))?;
                guard.entry(id.clone()).or_insert(payload);
            }
            BlobBackend::Disk(root) => {
                let shard_dir = format!("{}/{}", &id[0..2], &id[2..4]);
                let rel_path = format!("{shard_dir}/{id}");
                if root.metadata(&rel_path).is_err() {
                    root.create_dir_all(&shard_dir)?;
                    let tmp_path = format!(".tmp/{id}.tmp");
                    {
                        let mut f = root.create(&tmp_path)?;
                        f.write_all(&payload)?;
                        f.sync_all()?;
                    }
                    if let Err(err) = root.rename(&tmp_path, root, &rel_path) {
                        let _ = root.remove_file(&tmp_path);
                        if root.metadata(&rel_path).is_err() {
                            return Err(StoreError::Io(err));
                        }
                    }
                }
            }
        }

        Ok(BlobMeta {
            id,
            mime_type: mime_type.to_owned(),
            filename: filename.to_owned(),
            size_bytes: data.len() as i64,
            stored_bytes,
            encoding,
            thread_id: thread_id.to_owned(),
            created_at_ms: now_ms(),
        })
    }

    pub(crate) fn read_content(&self, id: &str, encoding: &str) -> Result<Bytes, StoreError> {
        if !is_valid_blob_id(id) {
            return Err(StoreError::NotFound(format!("blob {id}")));
        }
        let stored = match &self.backend {
            BlobBackend::Memory(map) => {
                let guard = map
                    .lock()
                    .map_err(|_| StoreError::Invalid("blob mem lock poisoned".to_owned()))?;
                guard
                    .get(id)
                    .cloned()
                    .ok_or_else(|| StoreError::NotFound(format!("blob {id}")))?
            }
            BlobBackend::Disk(root) => {
                let rel_path = format!("{}/{}/{id}", &id[0..2], &id[2..4]);
                let mut f = root.open(&rel_path)?;
                let mut buf = Vec::new();
                f.read_to_end(&mut buf)?;
                Bytes::from(buf)
            }
        };

        if encoding == "zstd" {
            let decoded = zstd::stream::decode_all(stored.as_ref())?;
            Ok(Bytes::from(decoded))
        } else {
            Ok(stored)
        }
    }

    /// Deletes a blob's backing content by SHA-256 ID (used by `Store::gc_blobs`).
    pub(crate) fn delete_content(&self, id: &str) -> Result<bool, StoreError> {
        if !is_valid_blob_id(id) {
            return Ok(false);
        }
        match &self.backend {
            BlobBackend::Memory(map) => {
                let mut guard = map
                    .lock()
                    .map_err(|_| StoreError::Invalid("blob mem lock poisoned".to_owned()))?;
                Ok(guard.remove(id).is_some())
            }
            BlobBackend::Disk(root) => {
                let rel_path = format!("{}/{}/{id}", &id[0..2], &id[2..4]);
                match root.remove_file(&rel_path) {
                    Ok(()) => Ok(true),
                    Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
                    Err(e) => Err(StoreError::Io(e)),
                }
            }
        }
    }

    /// Sweeps stale `.tmp/*.tmp` and `.part` files older than `max_age`.
    pub(crate) fn gc_stale_temp_files(&self, max_age: std::time::Duration) -> Result<usize, StoreError> {
        let BlobBackend::Disk(root) = &self.backend else {
            return Ok(0);
        };
        let Ok(tmp_dir) = root.open_dir(".tmp") else {
            return Ok(0);
        };
        let now = std::time::SystemTime::now();
        let mut removed = 0usize;
        for entry in tmp_dir.entries()? {
            let entry = entry?;
            let name = entry.file_name();
            let name_str = name.to_string_lossy();
            if !(name_str.ends_with(".tmp") || name_str.ends_with(".part")) {
                continue;
            }
            let Ok(meta) = entry.metadata() else {
                continue;
            };
            let stale = meta
                .modified()
                .ok()
                .and_then(|m| now.duration_since(m.into_std()).ok())
                .is_some_and(|age| age >= max_age);
            if stale && tmp_dir.remove_file(&name).is_ok() {
                removed += 1;
            }
        }
        Ok(removed)
    }
}

fn is_valid_blob_id(id: &str) -> bool {
    id.len() == 64 && id.bytes().all(|b| b.is_ascii_hexdigit() && !b.is_ascii_uppercase())
}

fn is_compressible_mime(mime: &str) -> bool {
    let base = mime.split(';').next().unwrap_or("").trim().to_ascii_lowercase();
    base.starts_with("text/")
        || matches!(
            base.as_str(),
            "application/json" | "application/javascript" | "application/xml" | "image/svg+xml"
        )
}
