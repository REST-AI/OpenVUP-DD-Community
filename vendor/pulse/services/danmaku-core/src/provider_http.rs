use std::io;
use std::time::Duration;

use reqwest::{header, Client, StatusCode, Url};
use serde_json::Value;

#[derive(Clone)]
pub(crate) struct ProviderHttp {
    client: Client,
    #[cfg(feature = "fixture-upstream")]
    fixture: Option<Url>,
}

#[derive(Debug)]
pub(crate) enum Error {
    Status { status: StatusCode, challenge: bool },
    Timeout,
    Unavailable,
    TooLarge,
    Invalid,
}

enum Headers {
    Public,
    #[cfg(any(feature = "cloud-service", feature = "local-service"))]
    BilibiliCard,
}

impl ProviderHttp {
    pub(crate) fn new(fixture_env: &str) -> io::Result<Self> {
        #[cfg(not(feature = "fixture-upstream"))]
        if std::env::var_os(fixture_env).is_some() {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "provider-fixture-unavailable",
            ));
        }
        #[cfg(feature = "fixture-upstream")]
        let fixture = match std::env::var(fixture_env) {
            Ok(origin) => {
                let url = Url::parse(&origin)
                    .ok()
                    .filter(|url| {
                        url.scheme() == "http"
                            && url.host_str() == Some("127.0.0.1")
                            && url.port().is_some()
                            && url.path() == "/"
                            && url.username().is_empty()
                            && url.password().is_none()
                            && url.query().is_none()
                            && url.fragment().is_none()
                    })
                    .ok_or_else(|| {
                        io::Error::new(io::ErrorKind::InvalidInput, "invalid-provider-fixture")
                    })?;
                Some(url)
            }
            Err(_) => None,
        };
        let builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .connect_timeout(Duration::from_secs(3));
        #[cfg(feature = "fixture-upstream")]
        let builder = if fixture.is_some() {
            builder.no_proxy()
        } else {
            builder
        };
        let client = builder.build().map_err(io::Error::other)?;
        Ok(Self {
            client,
            #[cfg(feature = "fixture-upstream")]
            fixture,
        })
    }

    pub(crate) async fn get(
        &self,
        origin: &str,
        path: &str,
        query: &[(&str, &str)],
        timeout: Duration,
        limit: usize,
    ) -> Result<Value, Error> {
        self.fetch(origin, path, query, timeout, limit, Headers::Public)
            .await
    }

    #[cfg(any(feature = "cloud-service", feature = "local-service"))]
    pub(crate) async fn card(
        &self,
        origin: &str,
        path: &str,
        query: &[(&str, &str)],
        timeout: Duration,
        limit: usize,
    ) -> Result<Value, Error> {
        self.fetch(origin, path, query, timeout, limit, Headers::BilibiliCard)
            .await
    }

    async fn fetch(
        &self,
        origin: &str,
        path: &str,
        query: &[(&str, &str)],
        timeout: Duration,
        limit: usize,
        headers: Headers,
    ) -> Result<Value, Error> {
        if !path.starts_with('/')
            || path.starts_with("//")
            || path.contains('\\')
            || path.bytes().any(|byte| byte.is_ascii_control())
        {
            return Err(Error::Invalid);
        }
        let base = Url::parse(origin).map_err(|_| Error::Invalid)?;
        if base.scheme() != "https" || !base.username().is_empty() || base.password().is_some() {
            return Err(Error::Invalid);
        }
        #[cfg(feature = "fixture-upstream")]
        let base = self.fixture.as_ref().unwrap_or(&base);
        let mut url = base.join(path).map_err(|_| Error::Invalid)?;
        if !url.username().is_empty() || url.password().is_some() || url.origin() != base.origin() {
            return Err(Error::Invalid);
        }
        if !query.is_empty() {
            url.query_pairs_mut().extend_pairs(query);
        }
        let mut request = self
            .client
            .get(url)
            .timeout(timeout)
            .header(header::ACCEPT, "application/json");
        request = match headers {
            Headers::Public => request,
            #[cfg(any(feature = "cloud-service", feature = "local-service"))]
            Headers::BilibiliCard => request
                .header(header::USER_AGENT, "Mozilla/5.0")
                .header(header::REFERER, "https://www.bilibili.com/"),
        };
        let mut response = request.send().await.map_err(request_error)?;
        if !response.status().is_success() {
            return Err(Error::Status {
                status: response.status(),
                challenge: response
                    .headers()
                    .get("cf-mitigated")
                    .is_some_and(|value| value == "challenge"),
            });
        }
        if response
            .content_length()
            .is_some_and(|length| length > limit as u64)
        {
            return Err(Error::TooLarge);
        }
        let mut data = Vec::new();
        while let Some(bytes) = response.chunk().await.map_err(request_error)? {
            if bytes.len() > limit.saturating_sub(data.len()) {
                return Err(Error::TooLarge);
            }
            data.extend_from_slice(&bytes);
        }
        serde_json::from_slice(&data).map_err(|_| Error::Invalid)
    }
}

fn request_error(error: reqwest::Error) -> Error {
    if error.is_timeout() {
        Error::Timeout
    } else {
        Error::Unavailable
    }
}
