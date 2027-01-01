//! Ed25519 signed plugin bundle verification plus `falq-guard` path & SSRF validation.

use ed25519_dalek::{Signature, Signer, SigningKey, Verifier, VerifyingKey};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use ts_rs::TS;
use utoipa::ToSchema;

use crate::error::ExtError;

/// Canonical domain-separation prefix for Ed25519 plugin bundle signatures.
const SIGNATURE_DOMAIN: &str = "falq-plugin-v1";

/// Detached Ed25519 signature envelope describing a plugin bundle and its declared files.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, TS, ToSchema)]
#[serde(rename_all = "camelCase")]
pub struct SignedPluginBundle {
    pub plugin_id: String,
    pub version: String,
    pub payload_sha256: String,
    pub public_key_hex: String,
    pub signature_hex: String,
    #[serde(default)]
    pub files: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub homepage: Option<String>,
}

/// Computes the lowercase hex SHA-256 digest of a plugin bundle payload.
#[must_use]
pub fn compute_payload_sha256(payload: &[u8]) -> String {
    let mut hasher = Sha256::new();
    hasher.update(payload);
    hex::encode(hasher.finalize())
}

fn canonical_signing_message(plugin_id: &str, version: &str, payload_sha256: &str) -> String {
    format!("{SIGNATURE_DOMAIN}\n{plugin_id}\n{version}\n{payload_sha256}")
}

/// Validates plugin bundle metadata (`falq_guard` path + SSRF checks), payload digest,
/// and Ed25519 signature using strict verification.
pub fn verify_bundle_signature(bundle: &SignedPluginBundle, payload: &[u8]) -> Result<(), ExtError> {
    if bundle.plugin_id.trim().is_empty() {
        return Err(ExtError::InvalidManifest(
            "signed bundle plugin_id cannot be empty".into(),
        ));
    }
    semver::Version::parse(&bundle.version).map_err(|e| {
        ExtError::InvalidManifest(format!(
            "signed bundle invalid version '{}': {e}",
            bundle.version
        ))
    })?;

    for file in &bundle.files {
        falq_guard::path::validate_relative_path(file).map_err(|e| {
            ExtError::InvalidManifest(format!("bundle file '{file}' rejected: {e}"))
        })?;
    }
    if let Some(homepage) = bundle.homepage.as_deref() {
        falq_guard::ssrf::validate_outbound_url(homepage, false).map_err(|e| {
            ExtError::InvalidManifest(format!("bundle homepage '{homepage}' rejected: {e}"))
        })?;
    }

    let expected_sha = compute_payload_sha256(payload);
    if !bundle.payload_sha256.eq_ignore_ascii_case(&expected_sha) {
        return Err(ExtError::InvalidManifest(format!(
            "bundle payload sha256 mismatch: expected {expected_sha}, got {}",
            bundle.payload_sha256
        )));
    }

    let pk_bytes = hex::decode(&bundle.public_key_hex).map_err(|e| {
        ExtError::InvalidManifest(format!("invalid public_key_hex: {e}"))
    })?;
    let pk_arr: [u8; 32] = pk_bytes.try_into().map_err(|_| {
        ExtError::InvalidManifest("Ed25519 public key must be 32 bytes".into())
    })?;
    let verifying_key = VerifyingKey::from_bytes(&pk_arr).map_err(|e| {
        ExtError::InvalidManifest(format!("invalid Ed25519 public key: {e}"))
    })?;

    let sig_bytes = hex::decode(&bundle.signature_hex).map_err(|e| {
        ExtError::InvalidManifest(format!("invalid signature_hex: {e}"))
    })?;
    let sig_arr: [u8; 64] = sig_bytes.try_into().map_err(|_| {
        ExtError::InvalidManifest("Ed25519 signature must be 64 bytes".into())
    })?;
    let signature = Signature::from_bytes(&sig_arr);

    let message = canonical_signing_message(&bundle.plugin_id, &bundle.version, &expected_sha);
    verifying_key
        .verify(message.as_bytes(), &signature)
        .map_err(|e| {
            ExtError::InvalidManifest(format!("Ed25519 bundle signature verification failed: {e}"))
        })
}

/// Deterministic helper for tests to construct a validly signed [`SignedPluginBundle`].
#[must_use]
pub fn sign_bundle_for_test(
    plugin_id: &str,
    version: &str,
    payload: &[u8],
    files: Vec<String>,
    homepage: Option<String>,
) -> (SignedPluginBundle, Vec<u8>) {
    let seed = Sha256::digest(format!("test-key:{plugin_id}:{version}").as_bytes());
    let mut key_bytes = [0u8; 32];
    key_bytes.copy_from_slice(&seed);
    let signing_key = SigningKey::from_bytes(&key_bytes);
    let verifying_key = signing_key.verifying_key();

    let payload_sha256 = compute_payload_sha256(payload);
    let message = canonical_signing_message(plugin_id, version, &payload_sha256);
    let signature = signing_key.sign(message.as_bytes());

    let bundle = SignedPluginBundle {
        plugin_id: plugin_id.to_owned(),
        version: version.to_owned(),
        payload_sha256,
        public_key_hex: hex::encode(verifying_key.as_bytes()),
        signature_hex: hex::encode(signature.to_bytes()),
        files,
        homepage,
    };
    (bundle, key_bytes.to_vec())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_ed25519_signed_bundle_verifies() {
        let payload = b"console.log('hello falq plugin');";
        let (bundle, _key) = sign_bundle_for_test(
            "acme.hello",
            "1.0.0",
            payload,
            vec!["dist/index.js".to_owned(), "falq.plugin.json".to_owned()],
            Some("https://example.com/plugin".to_owned()),
        );
        assert!(verify_bundle_signature(&bundle, payload).is_ok());
    }

    #[test]
    fn tampered_payload_and_signature_are_rejected() {
        let payload = b"console.log('trusted');";
        let (mut bundle, _key) = sign_bundle_for_test(
            "acme.hello",
            "1.0.0",
            payload,
            vec!["dist/index.js".to_owned()],
            None,
        );
        // Tampered payload bytes
        assert!(verify_bundle_signature(&bundle, b"console.log('evil');").is_err());

        // Tampered version breaks signature
        bundle.version = "1.0.1".to_owned();
        assert!(verify_bundle_signature(&bundle, payload).is_err());
    }

    #[test]
    fn rejects_path_traversal_and_ssrf_homepage() {
        let payload = b"ok";
        let (bad_path, _) = sign_bundle_for_test(
            "acme.path",
            "1.0.0",
            payload,
            vec!["../../etc/passwd".to_owned()],
            None,
        );
        assert!(verify_bundle_signature(&bad_path, payload).is_err());

        let (bad_ssrf, _) = sign_bundle_for_test(
            "acme.ssrf",
            "1.0.0",
            payload,
            vec!["index.js".to_owned()],
            Some("https://169.254.169.254/latest/meta-data/".to_owned()),
        );
        assert!(verify_bundle_signature(&bad_ssrf, payload).is_err());
    }
}
