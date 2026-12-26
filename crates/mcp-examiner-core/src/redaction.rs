use std::collections::{BTreeMap, BTreeSet};

use serde_json::Value;

use crate::{
    ImportResult, OAuthConfig, ResolutionContext, ServerProfile, TransportConfig, resolve_profile,
};

pub const REDACTED: &str = "[REDACTED]";
const MIN_RESOLVED_SECRET_BYTES: usize = 8;

#[derive(Debug, Clone, Default)]
pub struct Redactor {
    secrets: Vec<String>,
}

impl Redactor {
    pub fn for_connection(profile: &ServerProfile, context: &ResolutionContext) -> Self {
        let mut secrets = BTreeSet::new();
        secrets.extend(
            context
                .inputs
                .iter()
                .filter(|(id, value)| !value.is_empty() && !context.plain_inputs.contains(*id))
                .map(|(_, value)| value.clone()),
        );
        secrets.extend(
            context
                .secrets
                .values()
                .filter(|value| !value.is_empty())
                .cloned(),
        );
        collect_profile_secrets(profile, &mut secrets);
        // Finds values that come from variables, such as an API key in a URL.
        // This includes the inherited environment of local servers, where a
        // short value like "1" is not worth redacting everywhere.
        if let Ok(resolved) = resolve_profile(profile, context) {
            let mut resolved_secrets = BTreeSet::new();
            collect_profile_secrets(&resolved, &mut resolved_secrets);
            secrets.extend(
                resolved_secrets
                    .into_iter()
                    .filter(|value| value.len() >= MIN_RESOLVED_SECRET_BYTES),
            );
        }
        Self::from_secrets(secrets)
    }

    pub fn for_import_result(result: &ImportResult) -> Self {
        let mut secrets = BTreeSet::new();
        for input in &result.inputs {
            if input.secret
                && let Some(default_value) = &input.default_value
                && !default_value.is_empty()
            {
                secrets.insert(default_value.clone());
            }
        }
        for profile in &result.profiles {
            collect_profile_secrets(profile, &mut secrets);
        }
        Self::from_secrets(secrets)
    }

    fn from_secrets(secrets: BTreeSet<String>) -> Self {
        let mut secrets = secrets.into_iter().collect::<Vec<_>>();
        secrets.sort_by_key(|value| std::cmp::Reverse(value.len()));
        Self { secrets }
    }

    pub fn register_sensitive_json(&mut self, value: &Value) {
        let mut secrets = self.secrets.iter().cloned().collect::<BTreeSet<_>>();
        collect_sensitive_json_values(value, &mut secrets);
        *self = Self::from_secrets(secrets);
    }

    pub fn redact_text(&self, value: &str) -> String {
        self.secrets.iter().fold(value.to_owned(), |text, secret| {
            text.replace(secret, REDACTED)
        })
    }

    pub fn redact_json(&self, value: &Value) -> Value {
        match value {
            Value::Object(object) => Value::Object(
                object
                    .iter()
                    .map(|(key, value)| {
                        let value = if is_sensitive_name(key) {
                            Value::String(REDACTED.to_owned())
                        } else {
                            self.redact_json(value)
                        };
                        (key.clone(), value)
                    })
                    .collect(),
            ),
            Value::Array(values) => {
                Value::Array(values.iter().map(|value| self.redact_json(value)).collect())
            }
            Value::String(value) => Value::String(self.redact_text(value)),
            value => value.clone(),
        }
    }

    pub fn redact_headers(&self, headers: &BTreeMap<String, String>) -> BTreeMap<String, String> {
        headers
            .iter()
            .map(|(name, value)| {
                let value = if is_sensitive_name(name) {
                    REDACTED.to_owned()
                } else {
                    self.redact_text(value)
                };
                (name.clone(), value)
            })
            .collect()
    }

    pub fn redact_profile(&self, profile: &ServerProfile) -> ServerProfile {
        let mut profile = profile.clone();
        profile.transport = match &profile.transport {
            TransportConfig::Stdio {
                command,
                args,
                cwd,
                env,
                env_file,
            } => TransportConfig::Stdio {
                command: self.redact_text(command),
                args: args.iter().map(|value| self.redact_text(value)).collect(),
                cwd: cwd.as_deref().map(|value| self.redact_text(value)),
                env: env
                    .iter()
                    .map(|(name, value)| {
                        let value = if is_sensitive_name(name) {
                            Value::String(REDACTED.to_owned())
                        } else {
                            self.redact_json(value)
                        };
                        (name.clone(), value)
                    })
                    .collect(),
                env_file: env_file.as_deref().map(|value| self.redact_text(value)),
            },
            TransportConfig::Http {
                url,
                headers,
                oauth,
            } => TransportConfig::Http {
                url: self.redact_text(url),
                headers: self.redact_headers(headers),
                oauth: oauth.as_ref().map(|oauth| self.redact_oauth(oauth)),
            },
            TransportConfig::Sse {
                url,
                headers,
                oauth,
            } => TransportConfig::Sse {
                url: self.redact_text(url),
                headers: self.redact_headers(headers),
                oauth: oauth.as_ref().map(|oauth| self.redact_oauth(oauth)),
            },
            TransportConfig::Auto {
                url,
                headers,
                oauth,
            } => TransportConfig::Auto {
                url: self.redact_text(url),
                headers: self.redact_headers(headers),
                oauth: oauth.as_ref().map(|oauth| self.redact_oauth(oauth)),
            },
            TransportConfig::Websocket { url, headers } => TransportConfig::Websocket {
                url: self.redact_text(url),
                headers: self.redact_headers(headers),
            },
        };
        profile
    }

    pub fn redact_import_result(&self, result: &ImportResult) -> ImportResult {
        let mut result = result.clone();
        result.profiles = result
            .profiles
            .iter()
            .map(|profile| self.redact_profile(profile))
            .collect();
        for input in &mut result.inputs {
            if input.secret && input.default_value.is_some() {
                input.default_value = Some(REDACTED.to_owned());
            }
        }
        result
    }

    fn redact_oauth(&self, oauth: &OAuthConfig) -> OAuthConfig {
        OAuthConfig {
            client_name: oauth
                .client_name
                .as_deref()
                .map(|value| self.redact_text(value)),
            client_id: oauth
                .client_id
                .as_deref()
                .map(|value| self.redact_text(value)),
            client_metadata_url: oauth
                .client_metadata_url
                .as_deref()
                .map(|value| self.redact_text(value)),
            callback_port: oauth.callback_port,
            scopes: oauth.scopes.as_deref().map(|value| self.redact_text(value)),
            auth_server_metadata_url: oauth
                .auth_server_metadata_url
                .as_deref()
                .map(|value| self.redact_text(value)),
            enterprise_managed: oauth.enterprise_managed,
        }
    }
}

fn collect_sensitive_json_values(value: &Value, secrets: &mut BTreeSet<String>) {
    match value {
        Value::Object(object) => {
            for (name, value) in object {
                if is_sensitive_name(name) {
                    if let Value::String(value) = value
                        && !value.is_empty()
                    {
                        secrets.insert(value.clone());
                    }
                } else {
                    collect_sensitive_json_values(value, secrets);
                }
            }
        }
        Value::Array(values) => {
            for value in values {
                collect_sensitive_json_values(value, secrets);
            }
        }
        _ => {}
    }
}

fn collect_profile_secrets(profile: &ServerProfile, secrets: &mut BTreeSet<String>) {
    match &profile.transport {
        TransportConfig::Http { url, headers, .. }
        | TransportConfig::Sse { url, headers, .. }
        | TransportConfig::Auto { url, headers, .. }
        | TransportConfig::Websocket { url, headers } => {
            collect_url_credentials(url, secrets);
            for (name, value) in headers {
                if is_sensitive_name(name) && !value.is_empty() {
                    secrets.insert(value.clone());
                }
            }
        }
        TransportConfig::Stdio { env, .. } => {
            for (name, value) in env {
                if is_sensitive_name(name)
                    && let Some(value) = value.as_str()
                    && !value.is_empty()
                {
                    secrets.insert(value.to_owned());
                }
            }
        }
    }
}

pub fn is_sensitive_name(name: &str) -> bool {
    let normalized = name
        .chars()
        .filter(|character| character.is_ascii_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect::<String>();

    if normalized.ends_with("endpoint") || normalized.ends_with("supported") {
        return false;
    }

    [
        "authorization",
        "cookie",
        "apikey",
        "password",
        "passwd",
        "secret",
    ]
    .iter()
    .any(|marker| normalized.contains(marker))
        || normalized == "token"
        || normalized.ends_with("token")
}

fn collect_url_credentials(url: &str, secrets: &mut BTreeSet<String>) {
    let Ok(url) = reqwest::Url::parse(url) else {
        return;
    };
    if !url.username().is_empty() {
        secrets.insert(url.username().to_owned());
    }
    if let Some(password) = url.password()
        && !password.is_empty()
    {
        secrets.insert(password.to_owned());
    }
    // Values are redacted in the form they have in the URL, and decoded.
    let encoded = url
        .query()
        .unwrap_or_default()
        .split('&')
        .map(|pair| pair.split_once('=').map_or("", |(_, value)| value));
    for ((name, value), encoded) in url.query_pairs().zip(encoded) {
        let sensitive = is_sensitive_name(&name)
            || ["key", "sig", "signature"]
                .iter()
                .any(|sensitive| name.eq_ignore_ascii_case(sensitive));
        // A variable is replaced later, and its name is not a secret.
        if sensitive && !value.is_empty() && !value.contains("${") {
            secrets.insert(value.into_owned());
            secrets.insert(encoded.to_owned());
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{
        ConfigSourceKind, FORMAT_VERSION, ProfileSource, ProtocolSelection, ServerProfile,
    };

    #[test]
    fn removes_connection_secrets_from_every_supported_shape() {
        let sentinel = "sentinel-secret-93e78";
        let managed_sentinel = "managed-secret-42f19";
        let profile = ServerProfile {
            format_version: FORMAT_VERSION,
            name: "redaction".to_owned(),
            transport: TransportConfig::Http {
                url: format!("https://user:{sentinel}@example.test/mcp"),
                headers: BTreeMap::from([
                    ("Authorization".to_owned(), format!("Bearer {sentinel}")),
                    ("X-Trace".to_owned(), format!("trace-{sentinel}")),
                ]),
                oauth: None,
            },
            protocol: ProtocolSelection::default(),
            source: ProfileSource {
                kind: ConfigSourceKind::Generic,
                path: None,
                scope: None,
            },
            timeout_ms: None,
            trusted: true,
        };
        let context = ResolutionContext {
            workspace_folder: None,
            environment: BTreeMap::new(),
            inputs: BTreeMap::from([("credential".to_owned(), sentinel.to_owned())]),
            secrets: BTreeMap::from([("api-token".to_owned(), managed_sentinel.to_owned())]),
            plain_inputs: BTreeSet::new(),
        };
        let redactor = Redactor::for_connection(&profile, &context);
        let data = serde_json::json!({
            "authorization": format!("Bearer {sentinel}"),
            "managed": managed_sentinel,
            "nested": [{ "message": format!("request failed for {sentinel}") }],
        });

        let redacted_text = redactor.redact_text(&format!(
            "request failed for https://user:{sentinel}@example.test/mcp"
        ));
        let redacted_json = redactor.redact_json(&data);
        let redacted_headers = redactor.redact_headers(match &profile.transport {
            TransportConfig::Http { headers, .. } => headers,
            _ => unreachable!(),
        });
        let output =
            serde_json::to_string(&(redacted_text, redacted_json, redacted_headers)).unwrap();

        assert!(!output.contains(sentinel));
        assert!(output.contains(REDACTED));
    }

    #[test]
    fn recognizes_common_sensitive_field_names() {
        for name in [
            "Authorization",
            "set-cookie",
            "X-API-Key",
            "access_token",
            "dbPassword",
            "id_token",
        ] {
            assert!(is_sensitive_name(name), "expected {name} to be sensitive");
        }
        assert!(!is_sensitive_name("content-type"));
        assert!(!is_sensitive_name("client-id"));
    }

    #[test]
    fn preserves_public_oauth_metadata_fields() {
        let data = serde_json::json!({
            "authorization_endpoint": "https://auth.example.test/authorize",
            "token_endpoint": "https://auth.example.test/token",
            "token_endpoint_auth_methods_supported": ["client_secret_post"],
            "token_type": "Bearer",
            "access_token": "access-secret",
            "refresh_token": "refresh-secret",
            "id_token": "id-secret",
        });

        let redacted = Redactor::default().redact_json(&data);

        assert_eq!(
            redacted["authorization_endpoint"],
            "https://auth.example.test/authorize"
        );
        assert_eq!(
            redacted["token_endpoint"],
            "https://auth.example.test/token"
        );
        assert_eq!(
            redacted["token_endpoint_auth_methods_supported"],
            serde_json::json!(["client_secret_post"])
        );
        assert_eq!(redacted["token_type"], "Bearer");
        assert_eq!(redacted["access_token"], REDACTED);
        assert_eq!(redacted["refresh_token"], REDACTED);
        assert_eq!(redacted["id_token"], REDACTED);
    }

    #[test]
    fn redacts_imported_profiles_and_secret_input_defaults() {
        let sentinel = "import-secret-a143";
        let input = format!(
            r#"{{
                "mcpServers": {{
                    "remote": {{
                        "type": "http",
                        "url": "https://user:{sentinel}@example.test/mcp",
                        "headers": {{"Authorization": "Bearer {sentinel}"}}
                    }}
                }},
                "inputs": [{{
                    "type": "promptString",
                    "id": "token",
                    "description": "Token",
                    "password": true,
                    "default": "{sentinel}"
                }}]
            }}"#
        );
        let result = crate::import_config(&input, ConfigSourceKind::Auto, None).unwrap();
        let redacted = Redactor::for_import_result(&result).redact_import_result(&result);
        let output = serde_json::to_string(&redacted).unwrap();

        assert!(!output.contains(sentinel));
        assert!(output.contains(REDACTED));
    }

    #[test]
    fn learns_secrets_from_sensitive_request_fields() {
        let sentinel = "dynamic-secret-71ba";
        let mut redactor = Redactor::default();
        redactor.register_sensitive_json(&serde_json::json!({
            "nested": {"apiToken": sentinel}
        }));

        assert_eq!(redactor.redact_text(sentinel), REDACTED);
    }

    fn http_profile(url: &str) -> ServerProfile {
        ServerProfile {
            format_version: FORMAT_VERSION,
            name: "url".to_owned(),
            transport: TransportConfig::Http {
                url: url.to_owned(),
                headers: BTreeMap::new(),
                oauth: None,
            },
            protocol: ProtocolSelection::default(),
            source: ProfileSource {
                kind: ConfigSourceKind::Generic,
                path: None,
                scope: None,
            },
            timeout_ms: None,
            trusted: true,
        }
    }

    #[test]
    fn removes_secrets_from_url_queries() {
        let context = ResolutionContext {
            environment: BTreeMap::from([("K".to_owned(), "from-environment".to_owned())]),
            ..ResolutionContext::default()
        };
        let profile = http_profile("https://a.test/mcp?api_key=a%2Fb&page=7&key=${env:K}");
        let redactor = Redactor::for_connection(&profile, &context);
        assert_eq!(
            redactor.redact_text("https://a.test/mcp?api_key=a%2Fb&page=7&key=from-environment"),
            format!("https://a.test/mcp?api_key={REDACTED}&page=7&key={REDACTED}")
        );
        assert_eq!(redactor.redact_text("a/b"), REDACTED);
        let TransportConfig::Http { url, .. } = redactor.redact_profile(&profile).transport else {
            unreachable!()
        };
        assert!(url.contains("${env:K}"), "{url}");
    }

    #[test]
    fn keeps_inputs_that_are_not_secret() {
        let input = |id: &str, value: &str| (id.to_owned(), value.to_owned());
        let context = ResolutionContext {
            inputs: BTreeMap::from([input("region", "eu"), input("pin", "1234")]),
            plain_inputs: BTreeSet::from(["region".to_owned()]),
            ..ResolutionContext::default()
        };
        let redactor = Redactor::for_connection(&http_profile("https://a.test/mcp"), &context);
        assert_eq!(redactor.redact_text("eu 1234"), format!("eu {REDACTED}"));
    }
}
