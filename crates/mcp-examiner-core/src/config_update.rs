//! Writes server changes back into an existing MCP configuration file.
//!
//! Configuration files such as `~/.claude.json` or VS Code's `mcp.json` hold
//! much more than the servers this app understands. Updates therefore patch the
//! original document: only the requested servers change, and anything unknown is
//! kept.

use std::{
    fs, io,
    io::Write,
    path::{Path, PathBuf},
};

use serde::{Deserialize, Serialize};
use serde_json::{Map, Value, json, ser::PrettyFormatter};
use thiserror::Error;

use crate::model::{ConfigInputDefinition, ConfigInputKind};

/// Server fields that the app edits. Other fields are left as they are.
const MANAGED_SERVER_FIELDS: &[&str] = &[
    "type",
    "command",
    "args",
    "cwd",
    "env",
    "envFile",
    "url",
    "headers",
    "oauth",
    "protocolEra",
    "timeout",
];

const MANAGED_OAUTH_FIELDS: &[&str] = &[
    "clientName",
    "clientId",
    "clientMetadataUrl",
    "callbackPort",
    "scopes",
    "authServerMetadataUrl",
    "enterpriseManaged",
];

#[derive(Debug, Error)]
pub enum ConfigUpdateError {
    #[error("could not read '{path}': {source}")]
    Read { path: String, source: io::Error },
    #[error("could not write '{path}': {source}")]
    Write { path: String, source: io::Error },
    #[error("the existing file is not valid JSON, so it was left unchanged: {0}")]
    InvalidJson(serde_json::Error),
    #[error("'{0}' in the existing file is not a JSON object, so the file was left unchanged")]
    NotAnObject(String),
    #[error(
        "the file already contains a server named '{0}' that is not the one being saved; rename the server and save again"
    )]
    NameTaken(String),
    #[error("could not serialize the configuration: {0}")]
    Serialize(serde_json::Error),
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerUpdate {
    pub name: String,
    /// Name of the entry this server was loaded from. `None` for a new server.
    #[serde(default)]
    pub previous_name: Option<String>,
    /// Claude project path that holds the server. `None` for the top level.
    #[serde(default)]
    pub scope: Option<String>,
    pub entry: Map<String, Value>,
}

/// The entry of a server that was removed in the app.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ServerRemoval {
    pub name: String,
    /// Claude project path that holds the server. `None` for the top level.
    #[serde(default)]
    pub scope: Option<String>,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ConfigUpdateRequest {
    pub servers: Vec<ServerUpdate>,
    /// Entries to delete. This happens first, so that their names are free.
    #[serde(default)]
    pub removed: Vec<ServerRemoval>,
    /// Definitions of the inputs the servers refer to. Existing ones are kept.
    #[serde(default)]
    pub inputs: Vec<ConfigInputDefinition>,
    /// Allows a server to take over an entry that it was not loaded from.
    #[serde(default)]
    pub replace_existing: bool,
}

/// Applies `update` to the file at `path`, creating it if needed, and returns
/// the content that was written. The file is replaced atomically, and it is not
/// touched when the update cannot be applied.
pub fn save_config(path: &Path, update: &ConfigUpdateRequest) -> Result<String, ConfigUpdateError> {
    let original = match fs::read_to_string(path) {
        Ok(content) => Some(content),
        Err(error) if error.kind() == io::ErrorKind::NotFound => None,
        Err(source) => {
            return Err(ConfigUpdateError::Read {
                path: path.display().to_string(),
                source,
            });
        }
    };
    let content = update_config(original.as_deref(), update)?;
    write_atomically(path, &content).map_err(|source| ConfigUpdateError::Write {
        path: path.display().to_string(),
        source,
    })?;
    Ok(content)
}

pub fn update_config(
    original: Option<&str>,
    update: &ConfigUpdateRequest,
) -> Result<String, ConfigUpdateError> {
    let original = original.filter(|content| !content.trim().is_empty());
    let mut document = match original {
        Some(content) => serde_json::from_str(content).map_err(ConfigUpdateError::InvalidJson)?,
        None => Value::Object(Map::new()),
    };
    let root = document
        .as_object_mut()
        .ok_or_else(|| ConfigUpdateError::NotAnObject("root".to_owned()))?;

    for removal in &update.removed {
        if let Some(servers) = existing_server_map(root, removal.scope.as_deref()) {
            servers.shift_remove(&removal.name);
        }
    }
    for server in &update.servers {
        let servers = server_map(root, server.scope.as_deref())?;
        apply_server(servers, server, update.replace_existing)?;
    }
    add_missing_inputs(root, &update.inputs)?;

    serialize_like(original, &document)
}

fn server_map<'a>(
    root: &'a mut Map<String, Value>,
    scope: Option<&str>,
) -> Result<&'a mut Map<String, Value>, ConfigUpdateError> {
    match scope {
        Some(scope) => {
            let project = child_object(child_object(root, "projects")?, scope)?;
            child_object(project, "mcpServers")
        }
        // Mirrors the lookup order used when importing.
        None if root.get("servers").is_some_and(Value::is_object) => child_object(root, "servers"),
        None => child_object(root, "mcpServers"),
    }
}

/// Like [`server_map`], but does not add anything to the document.
fn existing_server_map<'a>(
    root: &'a mut Map<String, Value>,
    scope: Option<&str>,
) -> Option<&'a mut Map<String, Value>> {
    let servers = match scope {
        Some(scope) => root
            .get_mut("projects")?
            .get_mut(scope)?
            .get_mut("mcpServers")?,
        None if root.get("servers").is_some_and(Value::is_object) => root.get_mut("servers")?,
        None => root.get_mut("mcpServers")?,
    };
    servers.as_object_mut()
}

fn child_object<'a>(
    parent: &'a mut Map<String, Value>,
    key: &str,
) -> Result<&'a mut Map<String, Value>, ConfigUpdateError> {
    parent
        .entry(key)
        .or_insert_with(|| Value::Object(Map::new()))
        .as_object_mut()
        .ok_or_else(|| ConfigUpdateError::NotAnObject(key.to_owned()))
}

fn apply_server(
    servers: &mut Map<String, Value>,
    update: &ServerUpdate,
    replace_existing: bool,
) -> Result<(), ConfigUpdateError> {
    let is_own_entry = update.previous_name.as_deref() == Some(update.name.as_str());
    if servers.contains_key(&update.name) && !is_own_entry && !replace_existing {
        return Err(ConfigUpdateError::NameTaken(update.name.clone()));
    }

    let previous_name = update
        .previous_name
        .as_deref()
        .filter(|name| servers.contains_key(*name));
    match previous_name {
        Some(previous_name) if previous_name != update.name => {
            // Rebuild the map so that a renamed server keeps its position.
            for (name, mut value) in std::mem::take(servers) {
                if name == previous_name {
                    merge_server(&mut value, &update.entry);
                    servers.insert(update.name.clone(), value);
                } else if name != update.name {
                    servers.insert(name, value);
                }
            }
        }
        _ => {
            let value = servers
                .entry(update.name.as_str())
                .or_insert_with(|| Value::Object(Map::new()));
            merge_server(value, &update.entry);
        }
    }
    Ok(())
}

fn merge_server(existing: &mut Value, entry: &Map<String, Value>) {
    let mut entry = entry.clone();
    if let (Some(existing_oauth), Some(Value::Object(oauth))) =
        (existing.get("oauth"), entry.get_mut("oauth"))
    {
        let mut merged = existing_oauth.clone();
        merge_fields(&mut merged, oauth, MANAGED_OAUTH_FIELDS);
        if let Value::Object(merged) = merged {
            *oauth = merged;
        }
    }
    merge_fields(existing, &entry, MANAGED_SERVER_FIELDS);
}

fn merge_fields(existing: &mut Value, updated: &Map<String, Value>, managed: &[&str]) {
    if !existing.is_object() {
        *existing = Value::Object(Map::new());
    }
    let Value::Object(existing) = existing else {
        return;
    };
    for field in managed {
        match updated.get(*field) {
            Some(value) => {
                existing.insert((*field).to_owned(), value.clone());
            }
            None => {
                existing.shift_remove(*field);
            }
        }
    }
}

fn add_missing_inputs(
    root: &mut Map<String, Value>,
    inputs: &[ConfigInputDefinition],
) -> Result<(), ConfigUpdateError> {
    if inputs.is_empty() {
        return Ok(());
    }
    let existing = root
        .entry("inputs")
        .or_insert_with(|| Value::Array(Vec::new()))
        .as_array_mut()
        .ok_or_else(|| ConfigUpdateError::NotAnObject("inputs".to_owned()))?;
    for input in inputs {
        let is_defined = existing
            .iter()
            .any(|value| value.get("id").and_then(Value::as_str) == Some(input.id.as_str()));
        if !is_defined {
            existing.push(input_value(input));
        }
    }
    Ok(())
}

fn input_value(input: &ConfigInputDefinition) -> Value {
    let mut value = json!({
        // The command of a command input is not imported, so ask for the value.
        "type": match input.kind {
            ConfigInputKind::Pick => "pickString",
            ConfigInputKind::Prompt | ConfigInputKind::Command => "promptString",
        },
        "id": input.id,
        "description": input.description,
    });
    if input.secret {
        value["password"] = Value::Bool(true);
    }
    if let Some(default) = &input.default_value {
        value["default"] = Value::String(default.clone());
    }
    if !input.options.is_empty() {
        value["options"] = json!(input.options);
    }
    value
}

/// Serializes with the indentation and trailing newline of the original file.
fn serialize_like(original: Option<&str>, document: &Value) -> Result<String, ConfigUpdateError> {
    let original = original.unwrap_or("{\n  \n}\n");
    let mut content = if original.trim().contains('\n') {
        let indent = original
            .lines()
            .skip(1)
            .map(|line| &line[..line.len() - line.trim_start().len()])
            .find(|indent| !indent.is_empty())
            .unwrap_or("  ");
        let mut buffer = Vec::new();
        let mut serializer = serde_json::Serializer::with_formatter(
            &mut buffer,
            PrettyFormatter::with_indent(indent.as_bytes()),
        );
        document
            .serialize(&mut serializer)
            .map_err(ConfigUpdateError::Serialize)?;
        String::from_utf8_lossy(&buffer).into_owned()
    } else {
        serde_json::to_string(document).map_err(ConfigUpdateError::Serialize)?
    };
    if original.ends_with('\n') {
        content.push('\n');
    }
    Ok(content)
}

fn write_atomically(path: &Path, content: &str) -> io::Result<()> {
    // Follow symlinks so that a linked dotfile is updated instead of replaced.
    let target = match path.canonicalize() {
        Ok(target) => target,
        Err(error) if error.kind() == io::ErrorKind::NotFound => {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            return fs::write(path, content);
        }
        Err(error) => return Err(error),
    };
    let permissions = fs::metadata(&target)?.permissions();
    let temporary = temporary_path(&target);
    let result = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(content.as_bytes())?;
        file.sync_all()?;
        fs::set_permissions(&temporary, permissions)?;
        fs::rename(&temporary, &target)
    })();
    if result.is_err() {
        let _ = fs::remove_file(&temporary);
    }
    result
}

fn temporary_path(target: &Path) -> PathBuf {
    let name = target.file_name().unwrap_or_default().to_string_lossy();
    target.with_file_name(format!(".{name}.{}.tmp", std::process::id()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn server(name: &str, previous_name: Option<&str>, entry: Value) -> ServerUpdate {
        ServerUpdate {
            name: name.to_owned(),
            previous_name: previous_name.map(str::to_owned),
            scope: None,
            entry: entry.as_object().unwrap().clone(),
        }
    }

    fn request(servers: Vec<ServerUpdate>) -> ConfigUpdateRequest {
        ConfigUpdateRequest {
            servers,
            ..ConfigUpdateRequest::default()
        }
    }

    #[test]
    fn changes_only_the_edited_server() {
        let original = r#"{
    "zeta": { "cost": 0.30000000000000004 },
    "mcpServers": {
        "b": { "command": "old", "args": ["x"], "disabled": true },
        "a": { "url": "https://example.test" }
    },
    "account": { "id": 1 }
}
"#;
        let updated = update_config(
            Some(original),
            &request(vec![server(
                "b",
                Some("b"),
                json!({ "type": "stdio", "command": "new" }),
            )]),
        )
        .unwrap();

        let expected = r#"{
    "zeta": {
        "cost": 0.30000000000000004
    },
    "mcpServers": {
        "b": {
            "command": "new",
            "disabled": true,
            "type": "stdio"
        },
        "a": {
            "url": "https://example.test"
        }
    },
    "account": {
        "id": 1
    }
}
"#;
        assert_eq!(updated, expected);
    }

    #[test]
    fn renames_in_place_and_keeps_unknown_fields() {
        let updated = update_config(
            Some(r#"{"servers":{"a":{"command":"a","dev":{"watch":1}},"b":{"command":"b"}}}"#),
            &request(vec![server("c", Some("a"), json!({ "command": "a" }))]),
        )
        .unwrap();
        assert_eq!(
            updated,
            r#"{"servers":{"c":{"command":"a","dev":{"watch":1}},"b":{"command":"b"}}}"#
        );
    }

    #[test]
    fn updates_the_project_a_server_came_from() {
        let mut update = server("a", Some("a"), json!({ "command": "new" }));
        update.scope = Some("/p".to_owned());
        let updated = update_config(
            Some(r#"{"projects":{"/p":{"history":[1],"mcpServers":{"a":{"command":"old"}}}}}"#),
            &request(vec![update]),
        )
        .unwrap();
        assert_eq!(
            updated,
            r#"{"projects":{"/p":{"history":[1],"mcpServers":{"a":{"command":"new"}}}}}"#
        );
    }

    #[test]
    fn refuses_to_replace_an_entry_the_server_was_not_loaded_from() {
        let original = Some(r#"{"mcpServers":{"a":{"broken":true},"b":{"command":"b"}}}"#);
        for previous_name in [None, Some("b")] {
            let mut update = request(vec![server("a", previous_name, json!({ "command": "x" }))]);
            assert!(matches!(
                update_config(original, &update),
                Err(ConfigUpdateError::NameTaken(name)) if name == "a"
            ));
            update.replace_existing = true;
            assert!(update_config(original, &update).is_ok());
        }
    }

    #[test]
    fn removes_only_the_given_entries() {
        let original = r#"{"other":1,"mcpServers":{"a":{"command":"a"},"b":{"command":"b"}},"projects":{"/p":{"mcpServers":{"a":{"command":"pa"}}}}}"#;
        let removal = |name: &str, scope: Option<&str>| ServerRemoval {
            name: name.to_owned(),
            scope: scope.map(str::to_owned),
        };
        let updated = update_config(
            Some(original),
            &ConfigUpdateRequest {
                // A missing entry was already deleted by someone else.
                removed: vec![removal("a", None), removal("a", Some("/gone"))],
                ..ConfigUpdateRequest::default()
            },
        )
        .unwrap();
        let updated: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            updated,
            json!({
                "other": 1,
                "mcpServers": {"b": {"command": "b"}},
                "projects": {"/p": {"mcpServers": {"a": {"command": "pa"}}}}
            })
        );

        // The name can be used again in the same update.
        let reused = ConfigUpdateRequest {
            removed: vec![removal("a", None)],
            ..request(vec![ServerUpdate {
                name: "a".to_owned(),
                previous_name: Some("b".to_owned()),
                scope: None,
                entry: Map::from_iter([("command".to_owned(), json!("b"))]),
            }])
        };
        let updated = update_config(Some(original), &reused).unwrap();
        let updated: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(updated["mcpServers"], json!({"a": {"command": "b"}}));
    }

    #[test]
    fn keeps_unknown_oauth_fields() {
        let updated = update_config(
            Some(r#"{"mcpServers":{"a":{"oauth":{"clientId":"old","scopes":"s","extra":1}}}}"#),
            &request(vec![server(
                "a",
                Some("a"),
                json!({ "oauth": { "clientId": "new" } }),
            )]),
        )
        .unwrap();
        assert_eq!(
            updated,
            r#"{"mcpServers":{"a":{"oauth":{"clientId":"new","extra":1}}}}"#
        );
    }

    #[test]
    fn adds_only_undefined_inputs() {
        let input = |id: &str| ConfigInputDefinition {
            id: id.to_owned(),
            kind: ConfigInputKind::Prompt,
            description: id.to_owned(),
            secret: true,
            default_value: None,
            options: Vec::new(),
        };
        let updated = update_config(
            Some(r#"{"inputs":[{"id":"a","type":"command","command":"x"}],"servers":{}}"#),
            &ConfigUpdateRequest {
                inputs: vec![input("a"), input("b")],
                ..ConfigUpdateRequest::default()
            },
        )
        .unwrap();
        let updated: Value = serde_json::from_str(&updated).unwrap();
        assert_eq!(
            updated["inputs"],
            json!([
                { "id": "a", "type": "command", "command": "x" },
                { "id": "b", "type": "promptString", "description": "b", "password": true }
            ])
        );
    }

    #[test]
    fn saves_atomically_and_leaves_invalid_files_alone() {
        let directory =
            std::env::temp_dir().join(format!("mcp-examiner-config-{}", std::process::id()));
        let path = directory.join("nested").join("mcp.json");
        let update = request(vec![server("a", None, json!({ "command": "a" }))]);

        let content = save_config(&path, &update).unwrap();
        assert_eq!(fs::read_to_string(&path).unwrap(), content);
        assert_eq!(
            content,
            "{\n  \"mcpServers\": {\n    \"a\": {\n      \"command\": \"a\"\n    }\n  }\n}\n"
        );

        #[cfg(unix)]
        {
            use std::os::unix::fs::{PermissionsExt, symlink};
            fs::set_permissions(&path, fs::Permissions::from_mode(0o600)).unwrap();
            let link = directory.join("link.json");
            symlink(&path, &link).unwrap();
            let update = request(vec![server("a", Some("a"), json!({ "command": "b" }))]);
            save_config(&link, &update).unwrap();
            assert!(fs::symlink_metadata(&link).unwrap().is_symlink());
            assert!(fs::read_to_string(&path).unwrap().contains("\"b\""));
            let mode = fs::metadata(&path).unwrap().permissions().mode();
            assert_eq!(mode & 0o777, 0o600);
        }

        fs::write(&path, "{ // comment\n}").unwrap();
        assert!(save_config(&path, &update).is_err());
        assert_eq!(fs::read_to_string(&path).unwrap(), "{ // comment\n}");
        assert_eq!(
            fs::read_dir(path.parent().unwrap()).unwrap().count(),
            1,
            "temporary files must be removed"
        );
        fs::remove_dir_all(directory).unwrap();
    }
}
