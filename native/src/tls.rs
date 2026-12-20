//! Certificates for every secure connection this program makes (the relay, a host's link,
//! Cloudflare, an AI partner's API).
//!
//! The bundled Mozilla list is tried first, exactly as before. When it refuses, the
//! operating system decides, as the player's browser would. Antivirus "HTTPS scanning"
//! (Avast, AVG, Kaspersky, ESET...) and office proxies re-sign every connection with
//! their own authority, which they add to the system's list. With only the bundled
//! list those players could not reach the relay at all (12/18, test/intercept.js),
//! while their browser worked.
use std::sync::{Arc, OnceLock};

use rustls::client::danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier};
use rustls::client::WebPkiServerVerifier;
use rustls::pki_types::{CertificateDer, ServerName, UnixTime};
use rustls::{ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme};

#[derive(Debug)]
struct BundledThenSystem {
    bundled: Arc<WebPkiServerVerifier>,
    system: Option<Arc<dyn ServerCertVerifier>>,
}

impl ServerCertVerifier for BundledThenSystem {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp_response: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, Error> {
        match self.bundled.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now) {
            Ok(ok) => Ok(ok),
            Err(bundled) => match &self.system {
                Some(system) => system.verify_server_cert(end_entity, intermediates, server_name, ocsp_response, now),
                None => Err(bundled),
            },
        }
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.bundled.verify_tls12_signature(message, cert, dss)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, Error> {
        self.bundled.verify_tls13_signature(message, cert, dss)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.bundled.supported_verify_schemes()
    }
}

// ring, as the rest of this program's TLS (reqwest, tungstenite) already uses.
#[allow(deprecated)]
fn build() -> ClientConfig {
    let provider = Arc::new(rustls::crypto::ring::default_provider());
    let roots = RootCertStore { roots: webpki_roots::TLS_SERVER_ROOTS.to_vec() };
    let bundled = WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
        .build()
        .expect("the bundled root list is valid");
    // No usable system store (a stripped-down Linux) leaves the bundled list alone, as before.
    let system = rustls_platform_verifier::Verifier::new(provider.clone())
        .ok()
        .map(|v| Arc::new(v) as Arc<dyn ServerCertVerifier>);
    ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .expect("ring supports the default TLS versions")
        .dangerous() // a custom verifier, not a disabled one: both lists still verify fully
        .with_custom_certificate_verifier(Arc::new(BundledThenSystem { bundled, system }))
        .with_no_client_auth()
}

/// The one TLS setup, built once.
pub fn client_config() -> Arc<ClientConfig> {
    static CONFIG: OnceLock<Arc<ClientConfig>> = OnceLock::new();
    CONFIG.get_or_init(|| Arc::new(build())).clone()
}

/// reqwest with this TLS setup (reqwest's own would use the bundled list only).
pub fn http() -> reqwest::ClientBuilder {
    reqwest::Client::builder().use_preconfigured_tls((*client_config()).clone())
}

/// For tokio-tungstenite's connect_async_tls_with_config.
pub fn ws_connector() -> tokio_tungstenite::Connector {
    tokio_tungstenite::Connector::Rustls(client_config())
}

#[cfg(test)]
mod tests {
    // The real refusals and acceptances run against an interceptor in test/intercept.js.
    #[test]
    fn builds_once_with_both_lists() {
        let a = super::client_config();
        let b = super::client_config();
        assert!(std::sync::Arc::ptr_eq(&a, &b));
        assert!(super::http().build().is_ok());
    }
}
