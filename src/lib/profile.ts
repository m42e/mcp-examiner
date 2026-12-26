import type {
  ConfigInputDefinition,
  ProtocolSelection,
  ServerProfile,
  TransportConfig,
} from "../contracts";

export type KeyValueEntry = {
  key: string;
  value: string;
  secret: boolean;
  secretId: string;
};

export type ServerDraft = {
  name: string;
  transportType: TransportConfig["type"];
  command: string;
  args: string;
  cwd: string;
  env: KeyValueEntry[];
  envFile: string;
  url: string;
  headers: KeyValueEntry[];
  protocol: string;
  timeout: string;
  oauthClientName: string;
  oauthClientId: string;
  oauthClientMetadataUrl: string;
  oauthScopes: string;
  oauthMetadataUrl: string;
  oauthCallbackPort: string;
  oauthEnterpriseManaged: boolean;
};

export type ServerEditorState = {
  originalName: string | null;
  draft: ServerDraft;
};

export function transportLabel(transport: TransportConfig) {
  switch (transport.type) {
    case "stdio":
      return "Standard I/O";
    case "http":
      return "Streamable HTTP";
    case "sse":
      return "HTTP + SSE";
    case "auto":
      return "Auto-detect";
    case "websocket":
      return "WebSocket";
  }
}

/** Such servers can be imported, edited, and saved, but not connected. */
export function isUnsupported(type: TransportConfig["type"]) {
  return type === "sse" || type === "websocket";
}

export function endpointLabel(transport: TransportConfig) {
  if (transport.type === "stdio") {
    return [transport.command, ...transport.args].join(" ");
  }
  return transport.url;
}

export function protocolValue(protocol: ProtocolSelection) {
  switch (protocol.mode) {
    case "legacy":
      return `exact:${protocol.version ?? "2025-11-25"}`;
    case "auto":
      return "auto";
    case "modern":
      return "exact:2026-07-28";
    case "exact":
      return `exact:${protocol.version}`;
  }
}

export function protocolFromValue(value: string): ProtocolSelection {
  if (value === "auto") {
    return { mode: "auto", legacyVersion: "2025-11-25" };
  }

  const version = value.replace("exact:", "");
  if (version === "2026-07-28") {
    return { mode: "modern" };
  }
  return { mode: "exact", version };
}

export function referencedInputIds(profile: ServerProfile) {
  const ids = new Set<string>();
  for (const match of JSON.stringify(profile).matchAll(/\$\{input:([^}]+)\}/g)) {
    ids.add(match[1]);
  }
  return ids;
}

export function referencedSecretIds(profile: ServerProfile) {
  const ids = new Set<string>();
  for (const match of JSON.stringify(profile).matchAll(/\$\{secret:([^}]+)\}/g)) {
    ids.add(match[1]);
  }
  return ids;
}

export function keyValueEntries(values: Record<string, unknown>) {
  return Object.entries(values).map(([key, value]) => {
    const stringValue = String(value);
    const secretMatch = stringValue.match(/^\$\{secret:([^}]+)\}$/);
    return {
      key,
      value: secretMatch ? "" : stringValue,
      secret: Boolean(secretMatch),
      secretId: secretMatch?.[1] ?? "",
    };
  });
}

export function emptyServerDraft(): ServerDraft {
  return {
    name: "",
    transportType: "http",
    command: "",
    args: "",
    cwd: "",
    env: [],
    envFile: "",
    url: "",
    headers: [],
    protocol: "auto",
    timeout: "",
    oauthClientName: "",
    oauthClientId: "",
    oauthClientMetadataUrl: "",
    oauthScopes: "",
    oauthMetadataUrl: "",
    oauthCallbackPort: "",
    oauthEnterpriseManaged: false,
  };
}

export function profileDraft(profile: ServerProfile): ServerDraft {
  const draft = emptyServerDraft();
  draft.name = profile.name;
  draft.transportType = profile.transport.type;
  draft.protocol = protocolValue(profile.protocol);
  draft.timeout = profile.timeoutMs?.toString() ?? "";
  if (profile.transport.type === "stdio") {
    draft.command = profile.transport.command;
    draft.args = profile.transport.args.join("\n");
    draft.cwd = profile.transport.cwd ?? "";
    draft.env = keyValueEntries(profile.transport.env);
    draft.envFile = profile.transport.envFile ?? "";
  } else {
    draft.url = profile.transport.url;
    draft.headers = keyValueEntries(profile.transport.headers);
    if (profile.transport.type !== "websocket" && profile.transport.oauth) {
      draft.oauthClientName = profile.transport.oauth.clientName ?? "";
      draft.oauthClientId = profile.transport.oauth.clientId ?? "";
      draft.oauthClientMetadataUrl = profile.transport.oauth.clientMetadataUrl ?? "";
      draft.oauthScopes = profile.transport.oauth.scopes ?? "";
      draft.oauthMetadataUrl = profile.transport.oauth.authServerMetadataUrl ?? "";
      draft.oauthCallbackPort = profile.transport.oauth.callbackPort?.toString() ?? "";
      draft.oauthEnterpriseManaged = profile.transport.oauth.enterpriseManaged;
    }
  }
  return draft;
}

export function entriesObject(entries: KeyValueEntry[]) {
  return Object.fromEntries(entries.filter((entry) => entry.key.trim()).map((entry) => {
    const key = entry.key.trim();
    if (!entry.secret) return [key, entry.value];
    const secretId = entry.secretId.trim();
    if (!secretId) throw new Error(`Secret ID is required for '${key}'.`);
    return [key, `\${secret:${secretId}}`];
  }));
}

export function draftProfile(draft: ServerDraft, sourcePath: string | null): ServerProfile {
  const timeout = draft.timeout.trim() ? Number(draft.timeout) : null;
  let transport: TransportConfig;
  if (draft.transportType === "stdio") {
    transport = {
      type: "stdio",
      command: draft.command.trim(),
      args: draft.args.split("\n").map((argument) => argument.trim()).filter(Boolean),
      cwd: draft.cwd.trim() || null,
      env: entriesObject(draft.env),
      envFile: draft.envFile.trim() || null,
    };
  } else if (draft.transportType === "websocket") {
    transport = {
      type: "websocket",
      url: draft.url.trim(),
      headers: entriesObject(draft.headers) as Record<string, string>,
    };
  } else {
    const hasOAuth = Boolean(draft.oauthClientName.trim() || draft.oauthClientId || draft.oauthClientMetadataUrl || draft.oauthScopes || draft.oauthMetadataUrl || draft.oauthCallbackPort || draft.oauthEnterpriseManaged);
    transport = {
      type: draft.transportType,
      url: draft.url.trim(),
      headers: entriesObject(draft.headers) as Record<string, string>,
      oauth: hasOAuth ? {
        clientName: draft.oauthClientName.trim() || null,
        clientId: draft.oauthClientId.trim() || null,
        clientMetadataUrl: draft.oauthClientMetadataUrl.trim() || null,
        callbackPort: draft.oauthCallbackPort ? Number(draft.oauthCallbackPort) : null,
        scopes: draft.oauthScopes.trim() || null,
        authServerMetadataUrl: draft.oauthMetadataUrl.trim() || null,
        enterpriseManaged: draft.oauthEnterpriseManaged,
      } : null,
    };
  }
  return {
    formatVersion: 1,
    name: draft.name.trim(),
    transport,
    protocol: protocolFromValue(draft.protocol),
    source: { kind: "generic", path: sourcePath, scope: null },
    timeoutMs: Number.isFinite(timeout) ? timeout : null,
    trusted: false,
  };
}

/** The config file entry a profile was loaded from or last saved to. */
export type SavedServer = {
  path: string;
  name: string;
  scope: string | null;
  entry: string;
};

type ServerUpdate = {
  name: string;
  previousName: string | null;
  scope: string | null;
  entry: Record<string, unknown>;
};

export type ConfigUpdate = {
  path: string;
  servers: ServerUpdate[];
  /** Entries to delete before the servers are written. */
  removed: { name: string; scope: string | null }[];
  inputs: ConfigInputDefinition[];
  replaceExisting: boolean;
};

/** Config file entry for a profile. Settings left at their default are omitted. */
export function serverEntry(profile: ServerProfile): Record<string, unknown> {
  const { transport, protocol } = profile;
  const shared = {
    protocolEra: protocol.mode === "auto"
      ? undefined
      : protocol.mode === "exact"
        ? protocol.version
        : protocol.mode,
    timeout: profile.timeoutMs ?? undefined,
  };
  const entry = transport.type === "stdio"
    ? {
        type: "stdio",
        command: transport.command,
        args: transport.args.length > 0 ? transport.args : undefined,
        cwd: transport.cwd ?? undefined,
        env: nonEmptyObject(transport.env),
        envFile: transport.envFile ?? undefined,
        ...shared,
      }
    : {
        type: transport.type === "websocket" ? "ws" : transport.type,
        url: transport.url,
        headers: nonEmptyObject(transport.headers),
        oauth: transport.type !== "websocket" && transport.oauth
          ? nonEmptyObject(Object.fromEntries(
              Object.entries(transport.oauth).filter(([, value]) => value !== null && value !== false),
            ))
          : undefined,
        ...shared,
      };
  return Object.fromEntries(Object.entries(entry).filter(([, value]) => value !== undefined));
}

function nonEmptyObject<T extends object>(value: T) {
  return Object.keys(value).length > 0 ? value : undefined;
}

export function savedServer(
  profile: ServerProfile,
  path: string,
  scope: string | null = profile.source.scope,
): SavedServer {
  return { path, name: profile.name, scope, entry: JSON.stringify(serverEntry(profile)) };
}

export function hasUnsavedChanges(profile: ServerProfile, saved: SavedServer | undefined) {
  return !saved
    || saved.name !== profile.name
    || saved.entry !== JSON.stringify(serverEntry(profile));
}

/**
 * Updates that write changed profiles back to the files they came from. New
 * profiles go to `newServerPath`. Unchanged servers are never written, and
 * `removed` ones are deleted.
 */
export function planSave(
  profiles: ServerProfile[],
  savedServers: Record<string, SavedServer>,
  inputs: Record<string, ConfigInputDefinition[]>,
  newServerPath: string,
  removed: SavedServer[],
): ConfigUpdate[] {
  const updates = new Map<string, ConfigUpdate>();
  for (const { path, name, scope } of removed) {
    updateFor(updates, path, false).removed.push({ name, scope });
  }
  for (const profile of profiles) {
    const saved = savedServers[profile.name];
    if (!hasUnsavedChanges(profile, saved)) continue;
    addToUpdate(updates, saved?.path ?? newServerPath, profile, saved, inputs, false);
  }
  return [...updates.values()];
}

/** Update that writes every profile to one file, chosen through "Save as". */
export function planSaveAs(
  profiles: ServerProfile[],
  savedServers: Record<string, SavedServer>,
  inputs: Record<string, ConfigInputDefinition[]>,
  path: string,
  removed: SavedServer[],
): ConfigUpdate {
  const updates = new Map<string, ConfigUpdate>();
  const update = updateFor(updates, path, true);
  for (const { name, scope } of removed.filter((entry) => entry.path === path)) {
    update.removed.push({ name, scope });
  }
  for (const profile of profiles) {
    const saved = savedServers[profile.name];
    addToUpdate(updates, path, profile, saved?.path === path ? saved : undefined, inputs, true);
  }
  return update;
}

function updateFor(updates: Map<string, ConfigUpdate>, path: string, replaceExisting: boolean) {
  const update = updates.get(path) ?? { path, servers: [], removed: [], inputs: [], replaceExisting };
  updates.set(path, update);
  return update;
}

function addToUpdate(
  updates: Map<string, ConfigUpdate>,
  path: string,
  profile: ServerProfile,
  saved: SavedServer | undefined,
  inputs: Record<string, ConfigInputDefinition[]>,
  replaceExisting: boolean,
) {
  const update = updateFor(updates, path, replaceExisting);
  update.servers.push({
    name: profile.name,
    previousName: saved?.name ?? null,
    scope: saved?.scope ?? null,
    entry: serverEntry(profile),
  });
  const referenced = referencedInputIds(profile);
  for (const input of inputs[profile.name] ?? []) {
    if (referenced.has(input.id) && !update.inputs.some((known) => known.id === input.id)) {
      update.inputs.push(input);
    }
  }
}
