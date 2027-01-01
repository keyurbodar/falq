//! SSRF guard rejecting private, loopback, link-local, CGNAT, multicast, metadata, and IPv4-mapped IPv6 targets.

use std::net::{IpAddr, Ipv4Addr, Ipv6Addr};

use url::Url;

use crate::GuardError;

/// Returns `true` if `ip` is globally routable and safe for outbound plugin/webhook/forge requests.
#[must_use]
pub fn is_public_ip(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(v4) => is_public_ipv4(v4),
        IpAddr::V6(v6) => is_public_ipv6(v6),
    }
}

/// Checks whether an IPv4 address is globally routable.
#[must_use]
pub fn is_public_ipv4(ip: Ipv4Addr) -> bool {
    let octets = ip.octets();
    let is_cgnat = octets[0] == 100 && (octets[1] & 0b1100_0000) == 64; // 100.64.0.0/10
    let is_benchmark = octets[0] == 198 && (octets[1] == 18 || octets[1] == 19); // 198.18.0.0/15
    let is_ietf_protocol = octets[0] == 192 && octets[1] == 0 && octets[2] == 0; // 192.0.0.0/24
    let is_reserved = octets[0] >= 240; // 240.0.0.0/4 + broadcast
    let is_this_network = octets[0] == 0; // 0.0.0.0/8

    !(ip.is_private()
        || ip.is_loopback()
        || ip.is_link_local()
        || ip.is_broadcast()
        || ip.is_documentation()
        || ip.is_multicast()
        || ip.is_unspecified()
        || is_cgnat
        || is_benchmark
        || is_ietf_protocol
        || is_reserved
        || is_this_network)
}

/// Checks whether an IPv6 address is globally routable (unwrapping IPv4-mapped & NAT64 prefixes).
#[must_use]
pub fn is_public_ipv6(ip: Ipv6Addr) -> bool {
    if let Some(mapped_v4) = ip.to_ipv4_mapped() {
        return is_public_ipv4(mapped_v4);
    }
    let segs = ip.segments();
    // NAT64 well-known prefix 64:ff9b::/96 -> embedded IPv4 in last 32 bits
    if segs[0] == 0x0064 && segs[1] == 0xff9b && segs[2] == 0 && segs[3] == 0 && segs[4] == 0 && segs[5] == 0 {
        let v4 = Ipv4Addr::new(
            (segs[6] >> 8) as u8,
            (segs[6] & 0xff) as u8,
            (segs[7] >> 8) as u8,
            (segs[7] & 0xff) as u8,
        );
        return is_public_ipv4(v4);
    }
    // Unique local fc00::/7
    let is_unique_local = (segs[0] & 0xfe00) == 0xfc00;
    // Link-local fe80::/10
    let is_link_local = (segs[0] & 0xffc0) == 0xfe80;
    // Site-local fec0::/10 (deprecated)
    let is_site_local = (segs[0] & 0xffc0) == 0xfec0;
    // Documentation 2001:db8::/32
    let is_documentation = segs[0] == 0x2001 && segs[1] == 0x0db8;

    !(ip.is_loopback()
        || ip.is_unspecified()
        || ip.is_multicast()
        || is_unique_local
        || is_link_local
        || is_site_local
        || is_documentation)
}

/// Validates an outbound URL against SSRF rules (scheme allowlist + host/IP check).
pub fn validate_outbound_url(raw: &str, allow_http: bool) -> Result<Url, GuardError> {
    let url = Url::parse(raw).map_err(|e| GuardError::SsrfBlocked {
        reason: format!("invalid url: {e}"),
    })?;
    match url.scheme() {
        "https" => {}
        "http" if allow_http => {}
        other => {
            return Err(GuardError::SsrfBlocked {
                reason: format!("disallowed scheme '{other}'"),
            });
        }
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err(GuardError::SsrfBlocked {
            reason: "embedded URL credentials are not allowed".to_owned(),
        });
    }
    let Some(host) = url.host_str() else {
        return Err(GuardError::SsrfBlocked {
            reason: "URL missing host".to_owned(),
        });
    };
    let lower = host.trim_end_matches('.').to_ascii_lowercase();
    if lower == "localhost"
        || lower.ends_with(".localhost")
        || lower.ends_with(".local")
        || lower.ends_with(".internal")
        || lower == "metadata.google.internal"
    {
        return Err(GuardError::SsrfBlocked {
            reason: format!("blocked local/internal host '{host}'"),
        });
    }
    // Strip IPv6 brackets if present
    let ip_candidate = lower.trim_start_matches('[').trim_end_matches(']');
    if let Ok(ip) = ip_candidate.parse::<IpAddr>()
        && !is_public_ip(ip)
    {
        return Err(GuardError::SsrfBlocked {
            reason: format!("blocked non-public IP '{ip}'"),
        });
    }
    Ok(url)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn blocks_private_loopback_cgnat_metadata_and_mapped_ipv6() {
        let blocked = [
            "http://127.0.0.1/admin",
            "https://169.254.169.254/latest/meta-data/",
            "https://10.0.0.1/secret",
            "https://172.16.0.5/",
            "https://192.168.1.1/",
            "https://100.64.0.1/",
            "https://[::1]/",
            "https://[::ffff:127.0.0.1]/",
            "https://[::ffff:169.254.169.254]/",
            "https://[fe80::1]/",
            "https://[fc00::1]/",
            "https://[64:ff9b::10.0.0.1]/",
            "https://localhost/foo",
            "https://metadata.google.internal/computeMetadata/v1/",
            "file:///etc/passwd",
            "https://user:pass@example.com/",
        ];
        for url in blocked {
            assert!(
                validate_outbound_url(url, true).is_err(),
                "expected SSRF block for {url}"
            );
        }
    }

    #[test]
    fn allows_public_https_and_public_ips() {
        assert!(validate_outbound_url("https://api.github.com/repos", false).is_ok());
        assert!(validate_outbound_url("https://1.1.1.1/dns-query", false).is_ok());
        assert!(validate_outbound_url("https://[2606:4700:4700::1111]/", false).is_ok());
        assert!(validate_outbound_url("http://example.com/", false).is_err());
        assert!(validate_outbound_url("http://example.com/", true).is_ok());
    }
}
