//! Relay-origin proxy for the MCP Apps double-iframe sandbox.
//!
//! The resource CSP query is parsed only to reject malformed or unsupported
//! declarations. The response CSP is deliberately assembled exclusively from
//! relay-owned constants: a resource must never be able to widen this page's
//! policy through its URL.

use axum::{
    extract::RawQuery,
    http::{header, HeaderValue},
    response::{Html, IntoResponse, Response},
};
use serde::Deserialize;

const MAX_CSP_QUERY_BYTES: usize = 8_192;
// Percent-encoding can expand a valid 8192-byte JSON declaration by at most
// three times; the parameter name accounts for the remaining four bytes.
const MAX_RAW_CSP_QUERY_BYTES: usize = MAX_CSP_QUERY_BYTES * 3 + "csp=".len();
const SANDBOX_PROXY_HTML: &str = include_str!("app_sandbox.html");
const SANDBOX_PROXY_CSP: &str = "default-src 'none'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; connect-src 'self'; img-src 'self' data: blob:; font-src 'self' data: blob:; media-src 'self' data: blob:; frame-src 'self'; worker-src 'self' blob:; object-src 'none'; base-uri 'self'";

/// The subset of the MCP Apps resource CSP schema that this relay can safely
/// recognize. All fields are optional in the protocol, but values are accepted
/// only when they exactly match a source already owned by the fixed policy.
#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct McpUiResourceCsp {
    #[serde(default)]
    connect_domains: Vec<String>,
    #[serde(default)]
    resource_domains: Vec<String>,
    #[serde(default)]
    frame_domains: Vec<String>,
    #[serde(default)]
    base_uri_domains: Vec<String>,
}

/// Serve the static MCP Apps sandbox proxy without relay state or authentication.
///
/// A resource can declare a CSP in the query string, but v1 intentionally
/// supports only the relay-owned baseline. We parse and validate the typed
/// declaration before discarding it so malformed input never reaches a header
/// construction path.
pub async fn sandbox_proxy(RawQuery(query): RawQuery) -> Response {
    let _query_is_valid = query.as_deref().is_some_and(validate_csp_query);

    let mut response = Html(SANDBOX_PROXY_HTML).into_response();
    response.headers_mut().insert(
        header::CONTENT_SECURITY_POLICY,
        HeaderValue::from_static(SANDBOX_PROXY_CSP),
    );
    response
}

fn validate_csp_query(query: &str) -> bool {
    if query.len() > MAX_RAW_CSP_QUERY_BYTES {
        return false;
    }

    let mut csp_values = url::form_urlencoded::parse(query.as_bytes())
        .filter_map(|(name, value)| (name == "csp").then_some(value));
    let Some(csp_json) = csp_values.next() else {
        return false;
    };
    if csp_values.next().is_some() || csp_json.len() > MAX_CSP_QUERY_BYTES {
        return false;
    }

    let Ok(csp) = serde_json::from_str::<McpUiResourceCsp>(&csp_json) else {
        return false;
    };

    validate_sources(&csp.connect_domains, &["'self'"])
        && validate_sources(&csp.resource_domains, &["'self'", "data:", "blob:"])
        && validate_sources(&csp.frame_domains, &["'self'"])
        && validate_sources(&csp.base_uri_domains, &["'self'"])
}

fn validate_sources(sources: &[String], allowed: &[&str]) -> bool {
    sources
        .iter()
        .all(|source| allowed.iter().any(|candidate| source == candidate))
}

#[cfg(test)]
mod tests {
    use axum::{
        body::Body,
        http::{header, Method, Request, StatusCode},
        routing::get,
        Router,
    };
    use tower::ServiceExt;

    use super::{
        sandbox_proxy, validate_csp_query, MAX_CSP_QUERY_BYTES, SANDBOX_PROXY_CSP,
        SANDBOX_PROXY_HTML,
    };

    fn router() -> Router {
        Router::new().route("/app-sandbox/", get(sandbox_proxy))
    }

    async fn request(uri: &str) -> axum::response::Response {
        router()
            .oneshot(
                Request::builder()
                    .uri(uri)
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response")
    }

    async fn response_body(response: axum::response::Response) -> bytes::Bytes {
        axum::body::to_bytes(response.into_body(), usize::MAX)
            .await
            .expect("response body")
    }

    #[tokio::test]
    async fn serves_the_static_proxy_with_the_exact_baseline_csp() {
        let response = request("/app-sandbox/").await;

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_TYPE)
                .and_then(|value| value.to_str().ok()),
            Some("text/html; charset=utf-8")
        );
        assert_eq!(
            response
                .headers()
                .get(header::CONTENT_SECURITY_POLICY)
                .and_then(|value| value.to_str().ok()),
            Some(SANDBOX_PROXY_CSP)
        );
        assert!(!response.headers().contains_key("x-frame-options"));
        assert!(!SANDBOX_PROXY_CSP.contains("frame-ancestors"));
        assert_eq!(
            response_body(response).await.as_ref(),
            SANDBOX_PROXY_HTML.as_bytes()
        );
    }

    #[tokio::test]
    async fn only_get_is_allowed() {
        let response = router()
            .oneshot(
                Request::builder()
                    .method(Method::POST)
                    .uri("/app-sandbox/")
                    .body(Body::empty())
                    .expect("request"),
            )
            .await
            .expect("router response");

        assert_eq!(response.status(), StatusCode::METHOD_NOT_ALLOWED);
    }

    #[tokio::test]
    async fn every_invalid_or_unsupported_query_keeps_the_baseline_and_body() {
        let baseline = request("/app-sandbox/").await;
        let baseline_header = baseline
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .expect("baseline CSP")
            .clone();
        let baseline_body = response_body(baseline).await;
        let oversized = format!(
            "%7B%22connectDomains%22%3A%5B%22{}%22%5D%7D",
            "a".repeat(8_193)
        );
        let cases = [
            "",
            "not-json",
            "%5B%5D",
            "%7B%22connectDomains%22%3A%5B%22%27self%27%22%5D%2C%22unknown%22%3A%5B%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27self%27%3B%20https%3A%2F%2Fevil.example%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27self%27%2Chttps%3A%2F%2Fevil.example%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27self%27%20https%3A%2F%2Fevil.example%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27self%27%20%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22https%3A%2F%2Fevil.example%22%5D%7D",
            "%7B%22resourceDomains%22%3A%5B%22*%22%2C%22data%3A%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27unsafe-eval%27%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%27unsafe-inline%27%22%2C%22%27unsafe-inline%27%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%5Cr%5CnX-Injected%3A%20yes%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%5Cu0000%22%5D%7D",
            "%7B%22connectDomains%22%3A%5B%22%3C%2Fscript%3E%3Cscript%3Ealert(1)%3C%2Fscript%3E%22%5D%7D",
        ];

        for query in cases.into_iter().chain(std::iter::once(oversized.as_str())) {
            let response = request(&format!("/app-sandbox/?csp={query}")).await;
            assert_eq!(response.status(), StatusCode::OK, "case: {query}");
            assert_eq!(
                response.headers().get(header::CONTENT_SECURITY_POLICY),
                Some(&baseline_header),
                "case: {query}"
            );
            let body = response_body(response).await;
            assert_eq!(body, baseline_body, "case: {query}");
            assert!(
                !body
                    .windows(b"alert(1)".len())
                    .any(|window| window == b"alert(1)"),
                "query must not be reflected into the proxy body"
            );
        }

        let duplicate = request(
            "/app-sandbox/?csp=%7B%7D&csp=%7B%22connectDomains%22%3A%5B%22https%3A%2F%2Fevil.example%22%5D%7D",
        )
        .await;
        assert_eq!(duplicate.status(), StatusCode::OK);
        assert_eq!(
            duplicate.headers().get(header::CONTENT_SECURITY_POLICY),
            Some(&baseline_header)
        );
        assert_eq!(response_body(duplicate).await, baseline_body);

        let absent = request("/app-sandbox/?other=%7B%7D").await;
        assert_eq!(absent.status(), StatusCode::OK);
        assert_eq!(
            absent.headers().get(header::CONTENT_SECURITY_POLICY),
            Some(&baseline_header)
        );
        assert_eq!(response_body(absent).await, baseline_body);
    }

    #[tokio::test]
    async fn valid_typed_baseline_declaration_cannot_change_the_response() {
        let baseline = request("/app-sandbox/").await;
        let baseline_header = baseline
            .headers()
            .get(header::CONTENT_SECURITY_POLICY)
            .expect("baseline CSP")
            .clone();
        let baseline_body = response_body(baseline).await;
        let response = request(
            "/app-sandbox/?csp=%7B%22connectDomains%22%3A%5B%22%27self%27%22%5D%2C%22resourceDomains%22%3A%5B%22%27self%27%22%2C%22data%3A%22%2C%22blob%3A%22%5D%2C%22frameDomains%22%3A%5B%22%27self%27%22%5D%2C%22baseUriDomains%22%3A%5B%22%27self%27%22%5D%7D",
        )
        .await;

        assert_eq!(response.status(), StatusCode::OK);
        assert_eq!(
            response.headers().get(header::CONTENT_SECURITY_POLICY),
            Some(&baseline_header)
        );
        assert_eq!(response_body(response).await, baseline_body);
    }

    #[test]
    fn validates_each_csp_source_against_the_relay_owned_baseline() {
        assert!(validate_csp_query(
            "csp=%7B%22connectDomains%22%3A%5B%22%27self%27%22%5D%2C%22resourceDomains%22%3A%5B%22%27self%27%22%2C%22data%3A%22%2C%22blob%3A%22%5D%2C%22frameDomains%22%3A%5B%22%27self%27%22%5D%2C%22baseUriDomains%22%3A%5B%22%27self%27%22%5D%7D"
        ));
        assert!(!validate_csp_query(
            "csp=%7B%22connectDomains%22%3A%5B%22%27self%27%22%2C%22https%3A%2F%2Fevil.example%22%5D%7D"
        ));
        assert!(!validate_csp_query("csp=%7B%22connectDomains%22%3Anull%7D"));

        let encoded_oversize = format!("csp={}", "%41".repeat(MAX_CSP_QUERY_BYTES + 1));
        assert!(!validate_csp_query(&encoded_oversize));
    }
}
