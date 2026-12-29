use anyhow::{Context, Result};
use rcgen::{CertificateParams, DnType, KeyPair, SanType};
use std::fs;
use std::net::IpAddr;
use std::path::PathBuf;

pub struct TlsMaterial {
    pub cert_pem: String,
    pub key_pem: String,
}

fn cert_dir() -> PathBuf {
    dirs::config_dir()
        .unwrap_or_else(|| PathBuf::from("."))
        .join("myke")
        .join("certs")
}

/// Generates or loads a cached self-signed ECDSA certificate valid for the given LAN IP.
/// Automatically regenerates whenever the bound LAN IP changes.
pub fn ensure_tls_cert(lan_ip: &str) -> Result<TlsMaterial> {
    let dir = cert_dir();
    fs::create_dir_all(&dir).context("create cert directory")?;

    let cert_path = dir.join("cert.pem");
    let key_path = dir.join("key.pem");
    let ip_marker = dir.join("ip.txt");

    if cert_path.exists() && key_path.exists() && ip_marker.exists() {
        if let Ok(saved_ip) = fs::read_to_string(&ip_marker) {
            if saved_ip.trim() == lan_ip {
                if let (Ok(cert_pem), Ok(key_pem)) =
                    (fs::read_to_string(&cert_path), fs::read_to_string(&key_path))
                {
                    return Ok(TlsMaterial { cert_pem, key_pem });
                }
            }
        }
    }

    let material = generate_self_signed(lan_ip)?;
    fs::write(&cert_path, &material.cert_pem).context("write cert.pem")?;
    fs::write(&key_path, &material.key_pem).context("write key.pem")?;
    fs::write(&ip_marker, lan_ip).context("write ip.txt")?;

    Ok(material)
}

pub fn generate_self_signed(lan_ip: &str) -> Result<TlsMaterial> {
    let mut params = CertificateParams::new(vec!["myke.local".to_string(), "localhost".to_string()])?;
    params
        .distinguished_name
        .push(DnType::CommonName, "myke Local Mic");

    if let Ok(ip) = lan_ip.parse::<IpAddr>() {
        params.subject_alt_names.push(SanType::IpAddress(ip));
    }

    let key_pair = KeyPair::generate()?;
    let cert = params.self_signed(&key_pair)?;

    Ok(TlsMaterial {
        cert_pem: cert.pem(),
        key_pem: key_pair.serialize_pem(),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn generates_valid_pem_for_lan_ip() {
        let mat = generate_self_signed("192.168.1.42").expect("cert generation failed");
        assert!(mat.cert_pem.contains("BEGIN CERTIFICATE"));
        assert!(mat.key_pem.contains("BEGIN PRIVATE KEY"));
    }
}
