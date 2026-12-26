//! The HTTP + SSE transport of MCP 2024-11-05, which Streamable HTTP replaced.
//!
//! The server sends all its messages over one event stream. The first event
//! names the address that accepts the messages of the client.

use std::{collections::HashMap, future::Future, sync::Arc};

use futures::{StreamExt, stream::BoxStream};
use http::{HeaderName, HeaderValue};
use reqwest::Url;
use rmcp::{
    RoleClient,
    model::{ClientJsonRpcMessage, ServerJsonRpcMessage},
    transport::{
        Transport,
        streamable_http_client::{SseError, StreamableHttpClient, StreamableHttpError},
    },
};
use sse_stream::Sse;

use crate::{ErrorKind, ErrorReport, protocol::ProtocolError};

pub(crate) struct SseTransport<C> {
    client: C,
    endpoint: Arc<str>,
    headers: HashMap<HeaderName, HeaderValue>,
    /// Is `None` after the stream ended.
    events: Option<BoxStream<'static, Result<Sse, SseError>>>,
}

impl<C> SseTransport<C>
where
    C: StreamableHttpClient<Error = reqwest::Error> + Sync,
{
    /// Opens the event stream and waits for the address for messages.
    pub(crate) async fn open(
        client: C,
        url: &str,
        headers: HashMap<HeaderName, HeaderValue>,
    ) -> Result<Self, ProtocolError> {
        let mut events = client
            .get_stream(url.into(), None, None, None, headers.clone())
            .await?;
        let endpoint = loop {
            match events.next().await {
                Some(Ok(event)) if event.event.as_deref() == Some("endpoint") => {
                    break message_endpoint(url, event.data.as_deref().unwrap_or_default())?;
                }
                Some(Ok(_)) => {}
                Some(Err(error)) => {
                    return Err(missing_endpoint().details(error.to_string()).into());
                }
                None => return Err(missing_endpoint().into()),
            }
        };
        Ok(Self {
            client,
            endpoint: endpoint.as_str().into(),
            headers,
            events: Some(events),
        })
    }
}

fn missing_endpoint() -> ErrorReport {
    ErrorReport::new(
        ErrorKind::Protocol,
        "The event stream ended before the server named its address for messages",
    )
    .hint("Check that the URL leads to an HTTP + SSE endpoint. They often end in /sse.")
}

/// The messages carry the credentials of the server, so they must not go to
/// another one.
fn message_endpoint(url: &str, endpoint: &str) -> Result<Url, ProtocolError> {
    let invalid = |details: String| {
        ErrorReport::new(
            ErrorKind::Protocol,
            "The server named an invalid address for messages",
        )
        .details(details)
    };
    let base = Url::parse(url).map_err(|error| invalid(error.to_string()))?;
    let endpoint = endpoint.trim();
    if endpoint.is_empty() {
        return Err(invalid("The address is empty".to_owned()).into());
    }
    let endpoint = base
        .join(endpoint)
        .map_err(|error| invalid(error.to_string()))?;
    if endpoint.origin() != base.origin() {
        return Err(ErrorReport::new(
            ErrorKind::Protocol,
            "The server wants messages to be sent to a different address",
        )
        .hint("Credentials could leak, so nothing was sent there. A server behind a proxy may need to know its public address.")
        .details(format!(
            "Connected to: {}\nMessages to: {}",
            base.origin().ascii_serialization(),
            endpoint.origin().ascii_serialization()
        ))
        .into());
    }
    Ok(endpoint)
}

impl<C> Transport<RoleClient> for SseTransport<C>
where
    C: StreamableHttpClient<Error = reqwest::Error> + Sync,
{
    type Error = StreamableHttpError<reqwest::Error>;

    fn send(
        &mut self,
        message: ClientJsonRpcMessage,
    ) -> impl Future<Output = Result<(), Self::Error>> + Send + 'static {
        let client = self.client.clone();
        let endpoint = self.endpoint.clone();
        let headers = self.headers.clone();
        async move {
            // The answer arrives on the event stream.
            client
                .post_message(endpoint, message, None, None, headers)
                .await
                .map(|_| ())
        }
    }

    async fn receive(&mut self) -> Option<ServerJsonRpcMessage> {
        while let Some(Ok(event)) = self.events.as_mut()?.next().await {
            if !matches!(event.event.as_deref(), None | Some("" | "message")) {
                continue;
            }
            // Other data stays visible in the network log.
            if let Some(message) = event.data.and_then(|data| serde_json::from_str(&data).ok()) {
                return Some(message);
            }
        }
        self.events = None;
        None
    }

    async fn close(&mut self) -> Result<(), Self::Error> {
        self.events = None;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn resolves_the_address_for_messages() {
        let resolve = |endpoint| message_endpoint("https://a.test/mcp/sse?key=1", endpoint);
        assert_eq!(
            resolve("/messages?id=1").unwrap().as_str(),
            "https://a.test/messages?id=1"
        );
        assert_eq!(
            resolve("messages\n").unwrap().as_str(),
            "https://a.test/mcp/messages"
        );
        assert_eq!(
            resolve("https://a.test:443/messages").unwrap().as_str(),
            "https://a.test/messages"
        );
        for other in [
            "https://b.test/",
            "//b.test/",
            "http://a.test/",
            "https://a.test:8443/",
        ] {
            let error = resolve(other).unwrap_err().to_string();
            assert!(error.contains("different address"), "{other}: {error}");
        }
        assert!(resolve(" ").is_err());
    }
}
