use std::io;
use std::sync::{Arc, LazyLock};

use base64::{engine::general_purpose::STANDARD, Engine};
use percent_encoding::percent_decode_str;
use rustls::{ClientConfig, RootCertStore};
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpStream;
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::{header, HeaderValue};
use tokio_tungstenite::tungstenite::protocol::WebSocketConfig;
use tokio_tungstenite::{client_async_tls_with_config, Connector, MaybeTlsStream, WebSocketStream};
use url::Url;

use super::{Binding, Mode};
use crate::wire::MAX_FRAME_BYTES;

pub(super) type Socket = WebSocketStream<MaybeTlsStream<TcpStream>>;
const PROXY_HEADER_LIMIT: usize = 16 * 1024;
static TLS: LazyLock<Arc<ClientConfig>> = LazyLock::new(|| {
    let roots = RootCertStore::from_iter(webpki_roots::TLS_SERVER_ROOTS.iter().cloned());
    let config =
        ClientConfig::builder_with_provider(Arc::new(rustls::crypto::ring::default_provider()))
            .with_safe_default_protocol_versions()
            .expect("ring supports the configured TLS versions")
            .with_root_certificates(roots)
            .with_no_client_auth();
    Arc::new(config)
});

pub(crate) fn tls_connector() -> Connector {
    Connector::Rustls(TLS.clone())
}

pub(super) async fn connect(
    binding: &Binding,
    mode: Mode,
    fixture: Option<&Url>,
) -> io::Result<Socket> {
    let endpoint = fixture.unwrap_or(&binding.endpoint);
    let host = endpoint.host_str().ok_or_else(unavailable)?;
    let port = endpoint.port_or_known_default().ok_or_else(unavailable)?;
    let proxy = if fixture.is_none() && mode == Mode::Extension {
        proxy_for(host, port)?
    } else {
        None
    };
    let mut request = endpoint
        .as_str()
        .into_client_request()
        .map_err(|_| unavailable())?;
    request.headers_mut().insert(
        header::ORIGIN,
        HeaderValue::from_static("https://live.bilibili.com"),
    );
    request.headers_mut().insert(
        header::USER_AGENT,
        HeaderValue::from_bytes(binding.ua.as_bytes()).map_err(|_| unavailable())?,
    );
    let stream = if let Some(proxy) = proxy {
        connect_proxy(&proxy, host, port).await?
    } else {
        TcpStream::connect((host, port)).await?
    };
    let config = WebSocketConfig::default()
        .max_message_size(Some(MAX_FRAME_BYTES))
        .max_frame_size(Some(MAX_FRAME_BYTES))
        .max_write_buffer_size(MAX_FRAME_BYTES);
    let (socket, _) =
        client_async_tls_with_config(request, stream, Some(config), Some(tls_connector()))
            .await
            .map_err(|_| unavailable())?;
    Ok(socket)
}

fn proxy_for(host: &str, port: u16) -> io::Result<Option<Url>> {
    let bypass = ["no_proxy", "NO_PROXY"]
        .into_iter()
        .find_map(|name| std::env::var(name).ok());
    if bypass
        .as_deref()
        .is_some_and(|patterns| exempt(host, port, patterns))
    {
        return Ok(None);
    }
    let proxy = ["WSS_PROXY", "wss_proxy", "HTTPS_PROXY", "https_proxy"]
        .into_iter()
        .find_map(|name| std::env::var(name).ok().filter(|value| !value.is_empty()));
    let Some(proxy) = proxy else { return Ok(None) };
    let proxy = Url::parse(&proxy).map_err(|_| unavailable())?;
    if proxy.scheme() != "http" || proxy.host().is_none() {
        return Err(unavailable());
    }
    Ok(Some(proxy))
}

fn exempt(host: &str, port: u16, patterns: &str) -> bool {
    patterns.split(',').map(str::trim).any(|pattern| {
        if pattern == "*" {
            return true;
        }
        let mut pattern = pattern.trim_start_matches('.');
        if let Some((h, p)) = pattern.rsplit_once(':') {
            if p.parse::<u16>() != Ok(port) {
                return false;
            }
            pattern = h;
        }
        let pattern = pattern.to_ascii_lowercase();
        !pattern.is_empty()
            && (host == pattern
                || host
                    .strip_suffix(&pattern)
                    .is_some_and(|prefix| prefix.ends_with('.')))
    })
}

async fn connect_proxy(proxy: &Url, host: &str, port: u16) -> io::Result<TcpStream> {
    let proxy_host = proxy.host_str().ok_or_else(unavailable)?;
    let proxy_host = proxy_host.trim_start_matches('[').trim_end_matches(']');
    let mut stream = TcpStream::connect((proxy_host, proxy.port().unwrap_or(80))).await?;
    let authority = format!("{host}:{port}");
    let mut request = format!("CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\n");
    if !proxy.username().is_empty() || proxy.password().is_some() {
        let user = percent_decode_str(proxy.username())
            .decode_utf8()
            .map_err(|_| unavailable())?;
        let password = percent_decode_str(proxy.password().unwrap_or_default())
            .decode_utf8()
            .map_err(|_| unavailable())?;
        let authorization = STANDARD.encode(format!("{user}:{password}"));
        request.push_str(&format!("Proxy-Authorization: Basic {authorization}\r\n"));
    }
    request.push_str("\r\n");
    stream.write_all(request.as_bytes()).await?;

    // Stop exactly at the proxy headers. The same stream is about to start TLS.
    let mut head = Vec::with_capacity(256);
    for _ in 0..PROXY_HEADER_LIMIT {
        head.push(stream.read_u8().await?);
        if head.ends_with(b"\r\n\r\n") {
            let status = head.split(|byte| *byte == b'\r').next().unwrap_or_default();
            let mut fields = status.split(|byte| *byte == b' ');
            if matches!(fields.next(), Some(b"HTTP/1.0" | b"HTTP/1.1"))
                && fields.next() == Some(b"200")
            {
                return Ok(stream);
            }
            break;
        }
    }
    Err(unavailable())
}

fn unavailable() -> io::Error {
    // Do not return client-library errors containing connection URLs or headers.
    io::Error::other("upstream-connection-failed")
}
