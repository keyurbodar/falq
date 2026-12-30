//! AES-256-GCM + HKDF-SHA256 Vault with wait-free `ArcSwap` `SecretScrubber`.

use std::collections::HashMap;
use std::path::Path;
use std::sync::{Arc, Mutex};

use aes_gcm::aead::{Aead, KeyInit, Payload};
use aes_gcm::{Aes256Gcm, Nonce};
use arc_swap::ArcSwap;
use hkdf::Hkdf;
use rand::RngCore;
use sha2::Sha256;

use crate::StoreError;

/// Authenticated secret encryption + wait-free log/output scrubber.
pub struct Vault {
    cipher: Aes256Gcm,
    map: Mutex<HashMap<String, String>>,
    sorted_secrets: ArcSwap<Vec<String>>,
}

impl std::fmt::Debug for Vault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Vault").finish_non_exhaustive()
    }
}

impl Vault {
    pub(crate) fn new(data_dir: Option<&Path>, master_key: Option<[u8; 32]>) -> Result<Self, StoreError> {
        let master = match master_key {
            Some(k) => k,
            None => load_or_create_master_key(data_dir)?,
        };

        let hk = Hkdf::<Sha256>::new(Some(b"falq-vault-v1"), &master);
        let mut derived = [0u8; 32];
        hk.expand(b"aes-256-gcm", &mut derived)
            .map_err(|e| StoreError::Crypto(format!("hkdf expand: {e}")))?;

        let cipher = Aes256Gcm::new_from_slice(&derived)
            .map_err(|e| StoreError::Crypto(format!("aes-gcm init: {e}")))?;

        Ok(Self {
            cipher,
            map: Mutex::new(HashMap::new()),
            sorted_secrets: ArcSwap::from_pointee(Vec::new()),
        })
    }

    pub(crate) fn encrypt(&self, key: &str, plaintext: &str) -> Result<(Vec<u8>, Vec<u8>), StoreError> {
        let mut nonce_bytes = [0u8; 12];
        rand::rng().fill_bytes(&mut nonce_bytes);
        let nonce = Nonce::from_slice(&nonce_bytes);
        let ct = self
            .cipher
            .encrypt(
                nonce,
                Payload {
                    msg: plaintext.as_bytes(),
                    aad: key.as_bytes(),
                },
            )
            .map_err(|e| StoreError::Crypto(format!("encrypt {key}: {e}")))?;
        Ok((ct, nonce_bytes.to_vec()))
    }

    pub(crate) fn decrypt(&self, key: &str, ciphertext: &[u8], nonce_bytes: &[u8]) -> Result<String, StoreError> {
        if nonce_bytes.len() != 12 {
            return Err(StoreError::Crypto("invalid nonce length".to_owned()));
        }
        let nonce = Nonce::from_slice(nonce_bytes);
        let pt = self
            .cipher
            .decrypt(
                nonce,
                Payload {
                    msg: ciphertext,
                    aad: key.as_bytes(),
                },
            )
            .map_err(|e| StoreError::Crypto(format!("decrypt {key}: {e}")))?;
        String::from_utf8(pt).map_err(|e| StoreError::Crypto(format!("utf8 {key}: {e}")))
    }

    pub(crate) fn track_plaintext(&self, key: &str, plaintext: &str) {
        if let Ok(mut guard) = self.map.lock() {
            if plaintext.len() >= 6 {
                guard.insert(key.to_owned(), plaintext.to_owned());
            } else {
                guard.remove(key);
            }
            let mut vals: Vec<String> = guard.values().cloned().collect();
            vals.sort_by_key(|a| std::cmp::Reverse(a.len()));
            self.sorted_secrets.store(Arc::new(vals));
        }
    }

    /// Wait-free scrubber that replaces every stored secret (`len >= 6`) with `[REDACTED]`.
    #[must_use]
    pub fn scrub(&self, text: &str) -> String {
        if text.is_empty() {
            return String::new();
        }
        let secrets = self.sorted_secrets.load();
        if secrets.is_empty() {
            return text.to_owned();
        }
        let mut out = text.to_owned();
        for s in secrets.iter() {
            if out.contains(s.as_str()) {
                out = out.replace(s.as_str(), "[REDACTED]");
            }
        }
        out
    }
}

fn load_or_create_master_key(data_dir: Option<&Path>) -> Result<[u8; 32], StoreError> {
    if let Some(dir) = data_dir {
        let key_path = dir.join("vault.key");
        if key_path.exists() {
            let raw = std::fs::read_to_string(&key_path)?;
            let dec = hex::decode(raw.trim())
                .map_err(|e| StoreError::Crypto(format!("invalid vault.key hex: {e}")))?;
            if dec.len() != 32 {
                return Err(StoreError::Crypto("invalid vault.key length".to_owned()));
            }
            let mut key = [0u8; 32];
            key.copy_from_slice(&dec);
            return Ok(key);
        }
        let mut key = [0u8; 32];
        rand::rng().fill_bytes(&mut key);
        std::fs::write(&key_path, hex::encode(key))?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let _ = std::fs::set_permissions(&key_path, std::fs::Permissions::from_mode(0o600));
        }
        Ok(key)
    } else {
        let mut key = [0u8; 32];
        rand::rng().fill_bytes(&mut key);
        Ok(key)
    }
}
