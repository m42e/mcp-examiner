import { useEffect, useMemo, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { open as openDialog, save as saveDialog } from "@tauri-apps/plugin-dialog";
import type {
  AppInfo,
  ConfigInputDefinition,
  ConfigSourceKind,
  ConnectionSnapshot,
  ImportResult,
  OAuthCredentialSummary,
  ProtocolEvent,
  RecentConfig,
  ServerProfile,
  SecretSummary,
  ErrorReport,
} from "./contracts";
import {
  draftProfile,
  emptyServerDraft,
  hasUnsavedChanges,
  planSave,
  planSaveAs,
  profileDraft,
  protocolFromValue,
  referencedInputIds,
  referencedSecretIds,
  savedServer,
  serverEntry,
  type SavedServer,
  type ServerDraft,
  type ServerEditorState,
} from "./lib/profile";
import {
  emptyTestRunState,
  type TestDocument,
  type TestRunState,
  type TestRunStateUpdate,
} from "./lib/run";
import { discoveryErrorsForTab, discoveryErrorTitle } from "./lib/discovery";
import { confirmAction } from "./lib/confirm";
import { forgetKept } from "./lib/kept";
import { cancelRequests } from "./lib/requests";
import { importNotice, type Notice } from "./lib/notice";
import { errorReport, errorText, isAuthorizationRequired, isCancelled } from "./lib/errors";
import { isTauriRuntime } from "./lib/tauri";
import { isApproved, rememberApproval } from "./lib/trust";
import type { TabId } from "./lib/tabs";
import { EmptyWorkspace } from "./components/shell/EmptyWorkspace";
import { Overview } from "./components/panels/Overview";
import { ToolsPanel } from "./components/panels/ToolsPanel";
import { ResourcesPanel } from "./components/panels/ResourcesPanel";
import { PromptsPanel } from "./components/panels/PromptsPanel";
import { NetworkPanel } from "./components/panels/NetworkPanel";
import { ProtocolPanel } from "./components/panels/ProtocolPanel";
import { ConsolePanel } from "./components/panels/ConsolePanel";
import { DisconnectedPanel } from "./components/panels/DisconnectedPanel";
import { AutomationPanel } from "./components/panels/AutomationPanel";
import {
  fontScaleOptions,
  Titlebar,
  type FontScale,
} from "./components/shell/Titlebar";
import { ServerRail } from "./components/shell/ServerRail";
import { ServerHeader } from "./components/shell/ServerHeader";
import { WorkspaceTabs } from "./components/shell/WorkspaceTabs";
import { NoticeToast } from "./components/shell/NoticeToast";
import { ProblemBanner } from "./components/primitives/ProblemBanner";
import { ServerDialog } from "./components/dialogs/ServerDialog";
import { SecretsDialog } from "./components/dialogs/SecretsDialog";
import { ConfirmDialog } from "./components/dialogs/ConfirmDialog";
import { TrustDialog } from "./components/dialogs/TrustDialog";
import { ResolutionDialog } from "./components/dialogs/ResolutionDialog";
import { ImportDialog } from "./components/dialogs/ImportDialog";

const fallbackInfo: AppInfo = {
  name: "MCP Examiner",
  version: "0.1.0",
  formatVersion: 1,
  protocolVersions: [
    "2024-11-05",
    "2025-03-26",
    "2025-06-18",
    "2025-11-25",
    "2026-07-28",
  ],
};

const exampleConfig = `{
  "mcpServers": {
    "local-tools": {
      "command": "npx",
      "args": ["-y", "@example/mcp-server"]
    }
  }
}`;

const emptyTestDocument: TestDocument = { content: "", path: null };
const recentConfigsStorageKey = "mcp-examiner.recent-configs";
const fontScaleStorageKey = "mcp-examiner.font-scale";
const maxRecentConfigs = 8;

function profileHasClientMetadataUrl(profile: ServerProfile) {
  if (profile.transport.type === "stdio" || profile.transport.type === "websocket") return false;
  return Boolean(profile.transport.oauth?.clientMetadataUrl?.trim());
}

function omit<T>(values: Record<string, T>, key: string) {
  const next = { ...values };
  delete next[key];
  return next;
}

function readFontScale(): FontScale {
  if (typeof window === "undefined") return fontScaleOptions[0].value;
  try {
    const storedValue = Number(window.localStorage.getItem(fontScaleStorageKey));
    return (
      fontScaleOptions.find((option) => option.value === storedValue)?.value ??
      fontScaleOptions[0].value
    );
  } catch {
    return fontScaleOptions[0].value;
  }
}

function readRecentConfigs(): RecentConfig[] {
  if (typeof window === "undefined") return [];
  try {
    const value: unknown = JSON.parse(
      window.localStorage.getItem(recentConfigsStorageKey) ?? "[]",
    );
    if (!Array.isArray(value)) return [];
    const paths = value.filter(
      (entry): entry is RecentConfig =>
        typeof entry === "object" &&
        entry !== null &&
        typeof (entry as { path?: unknown }).path === "string" &&
        (entry as { path: string }).path.trim().length > 0,
    );
    return paths
      .filter(
        (entry, index) =>
          paths.findIndex((candidate) => candidate.path === entry.path) === index,
      )
      .slice(0, maxRecentConfigs);
  } catch {
    return [];
  }
}

function App() {
  const [appInfo, setAppInfo] = useState(fallbackInfo);
  const [fontScale, setFontScale] = useState<FontScale>(readFontScale);
  const [recentConfigs, setRecentConfigs] = useState<RecentConfig[]>(readRecentConfigs);
  const [profiles, setProfiles] = useState<ServerProfile[]>([]);
  const [selectedName, setSelectedName] = useState<string | null>(null);
  const [activeTab, setActiveTab] = useState<TabId>("overview");
  const [query, setQuery] = useState("");
  const [showImport, setShowImport] = useState(false);
  const [importContent, setImportContent] = useState(exampleConfig);
  // File shown in the import dialog, with its content as last read or written.
  const [importFile, setImportFile] = useState<{ path: string; content: string } | null>(null);
  // File that receives servers which do not belong to a file yet.
  const [workspacePath, setWorkspacePath] = useState<string | null>(null);
  const [savedServers, setSavedServers] = useState<Record<string, SavedServer>>({});
  // Entries that are deleted from their files with the next save.
  const [removedServers, setRemovedServers] = useState<SavedServer[]>([]);
  const [importSource, setImportSource] =
    useState<ConfigSourceKind>("auto");
  const [importResult, setImportResult] = useState<ImportResult | null>(null);
  const [importError, setImportError] = useState<string | null>(null);
  const [isImporting, setIsImporting] = useState(false);
  const [connections, setConnections] = useState<
    Record<string, ConnectionSnapshot>
  >({});
  const [connectingNames, setConnectingNames] = useState<Record<string, boolean>>({});
  const [oauthRequiredNames, setOauthRequiredNames] = useState<Record<string, boolean>>({});
  const [oauthDcrFallbackInputs, setOauthDcrFallbackInputs] = useState<Record<string, Record<string, string>>>({});
  const [oauthLoginName, setOauthLoginName] = useState<string | null>(null);
  const [connectionErrors, setConnectionErrors] = useState<Record<string, ErrorReport>>({});
  const [notice, setNotice] = useState<Notice | null>(null);
  const [protocolCounts, setProtocolCounts] = useState<Record<string, number>>({});
  const [testCounts, setTestCounts] = useState<Record<string, number>>({});
  const [testDocuments, setTestDocuments] = useState<Record<string, TestDocument>>({});
  const [testRuns, setTestRuns] = useState<Record<string, TestRunState>>({});
  const [profileInputs, setProfileInputs] = useState<
    Record<string, ConfigInputDefinition[]>
  >({});
  // Values that were entered for the last connection, without secrets.
  const [enteredInputs, setEnteredInputs] = useState<Record<string, Record<string, string>>>({});
  const [resolutionRequest, setResolutionRequest] = useState<{
    profile: ServerProfile;
    inputs: ConfigInputDefinition[];
    storedSecretIds: string[];
  } | null>(null);
  const [trustRequest, setTrustRequest] = useState<ServerProfile | null>(null);
  const [serverEditor, setServerEditor] = useState<ServerEditorState | null>(null);
  const [secrets, setSecrets] = useState<SecretSummary[]>([]);
  const [oauthCredentials, setOauthCredentials] = useState<OAuthCredentialSummary[]>([]);
  const [secretError, setSecretError] = useState<string | null>(null);
  const [showSecrets, setShowSecrets] = useState(false);

  function reportConnectionError(serverName: string, error: unknown) {
    setConnectionErrors((current) => ({ ...current, [serverName]: errorReport(error) }));
    setNotice({
      level: "error",
      title: `Could not connect to ${serverName}`,
      message: errorText(error),
      serverName,
    });
  }

  function clearConnectionError(serverName: string) {
    setConnectionErrors((current) => omit(current, serverName));
    setNotice((current) => (current?.serverName === serverName ? null : current));
  }

  function reportError(title: string, error: unknown) {
    setNotice({ level: "error", title, message: errorText(error) });
  }

  useEffect(() => {
    if (!isTauriRuntime()) return;
    invoke<AppInfo>("app_info").then(setAppInfo).catch(() => undefined);
    void refreshSecrets();
  }, []);

  useEffect(() => {
    if (typeof window === "undefined") return;
    try {
      window.localStorage.setItem(
        recentConfigsStorageKey,
        JSON.stringify(recentConfigs),
      );
      window.localStorage.setItem(fontScaleStorageKey, String(fontScale));
    } catch {
    }
  }, [fontScale, recentConfigs]);

  // The selection may change while a server is connecting.
  const selectedNameRef = useRef(selectedName);
  selectedNameRef.current = selectedName;

  const selectedProfile =
    profiles.find((profile) => profile.name === selectedName) ?? null;
  const selectedConnection = selectedName ? connections[selectedName] : null;
  const selectedTestDocument = selectedProfile
    ? testDocuments[selectedProfile.name] ?? emptyTestDocument
    : null;
  const selectedTestRun = selectedProfile
    ? testRuns[selectedProfile.name] ?? emptyTestRunState()
    : null;

  const tabCounts: Partial<Record<TabId, number>> = selectedProfile
    ? {
        tools: selectedConnection?.tools.length ?? 0,
        resources:
          (selectedConnection?.resources.length ?? 0) +
          (selectedConnection?.resourceTemplates.length ?? 0),
        prompts: selectedConnection?.prompts.length ?? 0,
        tests: testCounts[selectedProfile.name] ?? 0,
        protocol: protocolCounts[selectedProfile.name] ?? 0,
      }
    : {};
  const selectedError = selectedName ? connectionErrors[selectedName] ?? null : null;
  const discoveryErrors = discoveryErrorsForTab(selectedConnection, activeTab);
  const tabProblems: Partial<Record<TabId, boolean>> = {
    console: selectedError !== null,
    tools: discoveryErrorsForTab(selectedConnection, "tools").length > 0,
    resources: discoveryErrorsForTab(selectedConnection, "resources").length > 0,
    prompts: discoveryErrorsForTab(selectedConnection, "prompts").length > 0,
  };

  const configDirty = removedServers.length > 0 || profiles.some((profile) =>
    hasUnsavedChanges(profile, savedServers[profile.name]),
  );

  const filteredProfiles = useMemo(() => {
    const normalizedQuery = query.trim().toLowerCase();
    if (!normalizedQuery) return profiles;
    return profiles.filter((profile) =>
      profile.name.toLowerCase().includes(normalizedQuery),
    );
  }, [profiles, query]);

  async function refreshSecrets() {
    if (!isTauriRuntime()) {
      setSecretError("Secret management requires the MCP Examiner desktop runtime.");
      return;
    }
    try {
      const [storedSecrets, storedOauthCredentials] = await Promise.all([
        invoke<SecretSummary[]>("list_secrets"),
        invoke<OAuthCredentialSummary[]>("list_oauth_credentials", { profiles }),
      ]);
      setSecrets(storedSecrets);
      setOauthCredentials(storedOauthCredentials);
      setSecretError(null);
    } catch (error) {
      setSecretError(errorText(error));
    }
  }

  function openSecrets() {
    setShowSecrets(true);
    void refreshSecrets();
  }

  async function previewImport() {
    setIsImporting(true);
    setImportError(null);
    setImportResult(null);

    if (!isTauriRuntime()) {
      setImportError("Config import requires the MCP Examiner desktop runtime.");
      setIsImporting(false);
      return;
    }

    try {
      const result = await invoke<ImportResult>("import_config_preview", {
        content: importContent,
        source: importSource,
      });
      setImportResult(result);
    } catch (error) {
      setImportError(errorText(error));
    } finally {
      setIsImporting(false);
    }
  }

  async function loadConfigFile() {
    const path = await openDialog({
      multiple: false,
      filters: [{ name: "MCP configuration", extensions: ["json"] }],
    });
    if (!path) return;
    try {
      const content = await invoke<string>("read_document", { path });
      setImportContent(content);
      setImportFile({ path, content });
      setImportResult(null);
      setImportError(null);
    } catch (error) {
      setImportError(errorText(error));
    }
  }

  async function saveConfigFile() {
    const path = await saveDialog({
      defaultPath: importFile?.path ?? "mcp.json",
      filters: [{ name: "MCP configuration", extensions: ["json"] }],
    });
    if (!path) return;
    try {
      const savedPath = await invoke<string>("write_document", {
        request: { path, content: importContent },
      });
      setImportFile({ path: savedPath, content: importContent });
      rememberRecentConfig(savedPath);
      setImportError(null);
    } catch (error) {
      setImportError(errorText(error));
    }
  }

  function rememberRecentConfig(path: string) {
    setRecentConfigs((current) => [
      { path },
      ...current.filter((config) => config.path !== path),
    ].slice(0, maxRecentConfigs));
  }

  /**
   * `path` is the file that holds exactly these servers, if there is one.
   * Returns whether they were taken over.
   */
  async function installImport(result: ImportResult, path: string | null): Promise<boolean> {
    const existing = new Map(profiles.map((profile) => [profile.name, profile]));
    // Opening a file again keeps the connection and input of unchanged servers.
    const isUnchanged = (profile: ServerProfile) => {
      const current = existing.get(profile.name);
      const saved = savedServers[profile.name];
      return current !== undefined && saved?.path === path && saved.scope === profile.source.scope
        && JSON.stringify(serverEntry(current)) === JSON.stringify(serverEntry(profile));
    };
    const changed = result.profiles.filter((profile) => !isUnchanged(profile));
    const discarded = [
      ...changed.map((profile) => existing.get(profile.name)).filter((current) =>
        current !== undefined && hasUnsavedChanges(current, savedServers[current.name]),
      ).map((current) => current?.name),
      ...removedServers.filter((removed) => removed.path === path).map((removed) => removed.name),
    ];
    if (discarded.length > 0 && !(await confirmAction({
      title: "Discard unsaved changes?",
      message: `These servers are replaced by the ones in the configuration: ${[...new Set(discarded)].join(", ")}`,
      action: "Discard",
    }))) return false;
    for (const { name } of changed) {
      forgetKept(name);
      if (connectingNames[name]) await cancelRequests(name).catch(() => undefined);
      if (connections[name]) await closeConnection(name);
    }

    setSavedServers((current) => {
      const next = { ...current };
      for (const profile of result.profiles) {
        if (path) next[profile.name] = savedServer(profile, path);
        else delete next[profile.name];
      }
      return next;
    });
    // Loading a file brings back what was removed from it.
    setRemovedServers((current) => current.filter((removed) => removed.path !== path));
    const definitions = result.inputs ?? [];
    setOauthRequiredNames((current) => {
      const next = { ...current };
      for (const profile of result.profiles) delete next[profile.name];
      return next;
    });
    setConnectionErrors((current) => {
      const next = { ...current };
      for (const profile of result.profiles) delete next[profile.name];
      return next;
    });
    setProfileInputs((current) => {
      const next = { ...current };
      for (const profile of result.profiles) {
        const referenced = referencedInputIds(profile);
        next[profile.name] = definitions.filter((input) => referenced.has(input.id));
      }
      return next;
    });
    setProfiles((current) => {
      const importedNames = new Set(
        result.profiles.map((profile) => profile.name),
      );
      return [
        ...current.filter((profile) => !importedNames.has(profile.name)),
        ...result.profiles.map((profile) =>
          changed.includes(profile) ? profile : existing.get(profile.name) ?? profile,
        ),
      ];
    });
    setTestDocuments((current) => {
      const next = { ...current };
      for (const profile of result.profiles) {
        next[profile.name] ??= emptyTestDocument;
      }
      return next;
    });
    setTestCounts((current) => {
      const next = { ...current };
      for (const profile of result.profiles) next[profile.name] ??= 0;
      return next;
    });
    setSelectedName(result.profiles[0]?.name ?? null);
    setActiveTab("overview");
    return true;
  }

  async function acceptImport() {
    if (!importResult) return;
    const isUnedited = importFile?.content === importContent;
    if (!(await installImport(importResult, isUnedited ? importFile.path : null))) return;
    if (importFile) {
      setWorkspacePath(importFile.path);
      rememberRecentConfig(importFile.path);
    }
    setShowImport(false);
    setImportResult(null);
  }

  async function loadWorkspaceConfig(path: string) {
    if (!isTauriRuntime()) {
      reportError("Could not open the configuration", "This requires the MCP Examiner desktop runtime.");
      return;
    }
    try {
      const content = await invoke<string>("read_document", { path });
      const result = await invoke<ImportResult>("import_config_preview", {
        content,
        source: "auto",
      });
      if (!(await installImport(result, path))) return;
      setImportContent(content);
      setImportFile({ path, content });
      setImportResult(null);
      setImportError(null);
      setWorkspacePath(path);
      rememberRecentConfig(path);
      setNotice(importNotice(path, result.diagnostics));
    } catch (error) {
      reportError(`Could not open ${path}`, error);
    }
  }

  async function openWorkspaceConfig() {
    const path = await openDialog({
      multiple: false,
      filters: [{ name: "MCP configuration", extensions: ["json"] }],
    });
    if (!path) return;
    await loadWorkspaceConfig(path);
  }

  async function saveWorkspaceConfig(saveAs = false): Promise<boolean> {
    const hasNewServers = profiles.some((profile) => !savedServers[profile.name]);
    let path = workspacePath;
    if (saveAs || (!path && hasNewServers)) {
      path = await saveDialog({
        defaultPath: workspacePath ?? "mcp.json",
        filters: [{ name: "MCP configuration", extensions: ["json"] }],
      });
      if (!path) return false;
    }
    const updates = saveAs && path
      ? [planSaveAs(profiles, savedServers, profileInputs, path, removedServers)]
      : planSave(profiles, savedServers, profileInputs, path ?? "", removedServers);
    try {
      for (const update of updates) {
        const content = await invoke<string>("save_server_config", { request: update });
        setRemovedServers((current) => current.filter((removed) => removed.path !== update.path));
        const written = new Map(update.servers.map((server) => [server.name, server.scope]));
        setSavedServers((current) => {
          const next = { ...current };
          for (const profile of profiles) {
            const scope = written.get(profile.name);
            if (scope !== undefined) next[profile.name] = savedServer(profile, update.path, scope);
          }
          return next;
        });
        if (importFile?.path === update.path) {
          if (importContent === importFile.content) setImportContent(content);
          setImportFile({ path: update.path, content });
        }
        rememberRecentConfig(update.path);
      }
      if (path) setWorkspacePath(path);
      return true;
    } catch (error) {
      reportError("Could not save the configuration", error);
      return false;
    }
  }

  async function saveServerDraft(draft: ServerDraft, originalName: string | null) {
    const profile = draftProfile(draft, workspacePath);
    const original = profiles.find((candidate) => candidate.name === originalName);
    if (original) profile.source = original.source;
    // What users enter themselves does not need their approval.
    profile.trusted = original ? original.trusted : true;
    if (!profile.name) throw new Error("Server name is required.");
    if (profile.transport.type === "stdio" && !profile.transport.command) {
      throw new Error("Command is required for stdio servers.");
    }
    if (profile.transport.type !== "stdio" && !profile.transport.url) {
      throw new Error("URL is required for remote servers.");
    }
    if (profiles.some((candidate) => candidate.name === profile.name && candidate.name !== originalName)) {
      throw new Error(`A server named '${profile.name}' already exists.`);
    }
    const secretEntries = (draft.transportType === "stdio" ? draft.env : draft.headers)
      .filter((entry) => entry.secret && entry.key.trim() && entry.value);
    for (const entry of secretEntries) {
      if (!isTauriRuntime()) {
        throw new Error("Secret storage requires the MCP Examiner desktop runtime.");
      }
      await invoke<SecretSummary>("set_secret", {
        request: {
          id: entry.secretId.trim(),
          label: `${profile.name} / ${entry.key.trim()}`,
          value: entry.value,
        },
      });
    }
    setProfiles((current) => originalName
      ? current.map((candidate) => candidate.name === originalName ? profile : candidate)
      : [...current, profile]);
    setOauthRequiredNames((current) => {
      const next = { ...current };
      if (originalName) delete next[originalName];
      delete next[profile.name];
      return next;
    });
    if (originalName) clearConnectionError(originalName);
    if (originalName && originalName !== profile.name) {
      forgetKept(originalName);
      setSavedServers((current) => {
        const next = { ...current };
        if (current[originalName]) next[profile.name] = current[originalName];
        delete next[originalName];
        return next;
      });
      setProfileInputs((current) => {
        const next = { ...current, [profile.name]: current[originalName] ?? [] };
        delete next[originalName];
        return next;
      });
      setTestDocuments((current) => {
        const next = { ...current, [profile.name]: current[originalName] ?? emptyTestDocument };
        delete next[originalName];
        return next;
      });
      setTestCounts((current) => {
        const next = { ...current, [profile.name]: current[originalName] ?? 0 };
        delete next[originalName];
        return next;
      });
      setTestRuns((current) => {
        const next = { ...current };
        if (current[originalName]) next[profile.name] = current[originalName];
        delete next[originalName];
        return next;
      });
    } else if (!originalName) {
      setTestDocuments((current) => ({ ...current, [profile.name]: emptyTestDocument }));
      setTestCounts((current) => ({ ...current, [profile.name]: 0 }));
    }
    setSelectedName(profile.name);
    setActiveTab("overview");
    setServerEditor(null);
    if (secretEntries.length > 0) void refreshSecrets();
  }

  async function removeSelected() {
    if (!selectedProfile) return;
    const { name } = selectedProfile;
    const saved = savedServers[name];
    if (!(await confirmAction({
      title: `Remove ${name}?`,
      message: saved
        ? `It is deleted from ${saved.path} when you save the configuration.`
        : "It was not saved to a file.",
      action: "Remove",
    }))) return;
    if (saved) setRemovedServers((current) => [...current, saved]);
    const remaining = profiles.filter((profile) => profile.name !== name);
    setProfiles(remaining);
    setSelectedName(remaining[0]?.name ?? null);
    setActiveTab("overview");
    clearConnectionError(name);
    forgetKept(name);
    setSavedServers((current) => omit(current, name));
    setProfileInputs((current) => omit(current, name));
    setEnteredInputs((current) => omit(current, name));
    setOauthRequiredNames((current) => omit(current, name));
    setOauthDcrFallbackInputs((current) => omit(current, name));
    setProtocolCounts((current) => omit(current, name));
    setTestCounts((current) => omit(current, name));
    setTestDocuments((current) => omit(current, name));
    setTestRuns((current) => omit(current, name));
  }

  function updateProtocol(value: string) {
    if (!selectedProfile) return;
    setProfiles((current) =>
      current.map((profile) =>
        profile.name === selectedProfile.name
          ? { ...profile, protocol: protocolFromValue(value) }
          : profile,
      ),
    );
  }

  async function connectSelected() {
    if (!selectedProfile || !isTauriRuntime()) return;

    if (selectedProfile.trusted) await continueConnection(selectedProfile);
    else if (await isApproved(selectedProfile)) await trustAndConnect(selectedProfile);
    else setTrustRequest(selectedProfile);
  }

  async function trustAndConnect(untrusted: ServerProfile) {
    setTrustRequest(null);
    await rememberApproval(untrusted);
    const profile = { ...untrusted, trusted: true };
    setProfiles((current) =>
      current.map((candidate) => (candidate === untrusted ? profile : candidate)),
    );
    await continueConnection(profile);
  }

  async function continueConnection(profile: ServerProfile) {
    const inputs = profileInputs[profile.name] ?? [];
    let availableSecretIds = new Set<string>();
    if (isTauriRuntime()) {
      try {
        const storedSecrets = await invoke<SecretSummary[]>("list_secrets");
        setSecrets(storedSecrets);
        setSecretError(null);
        availableSecretIds = new Set(
          storedSecrets.filter((secret) => secret.available).map((secret) => secret.id),
        );
      } catch (error) {
        setSecretError(errorText(error));
        reportError("Could not read the stored secrets", error);
        return;
      }
    }

    const resolutionInputs = inputs.filter(
      (input) => !input.secret || !availableSecretIds.has(input.id),
    );
    const knownInputIds = new Set(inputs.map((input) => input.id));
    const requestedInputIds = new Set(resolutionInputs.map((input) => input.id));
    for (const id of referencedSecretIds(profile)) {
      if (!availableSecretIds.has(id) && !requestedInputIds.has(id)) {
        resolutionInputs.push({
          id,
          kind: "prompt",
          description: `Managed secret: ${id}`,
          secret: true,
          defaultValue: null,
          options: [],
        });
        requestedInputIds.add(id);
      }
    }
    for (const id of referencedInputIds(profile)) {
      if (!availableSecretIds.has(id) && !requestedInputIds.has(id) && !knownInputIds.has(id)) {
        resolutionInputs.push({
          id,
          kind: "prompt",
          description: `Configuration input: ${id}`,
          secret: true,
          defaultValue: null,
          options: [],
        });
        requestedInputIds.add(id);
      }
    }

    if (resolutionInputs.length > 0) {
      setResolutionRequest({
        profile,
        inputs: resolutionInputs,
        storedSecretIds: [...availableSecretIds],
      });
      return;
    }
    await connectProfile(profile, {});
  }

  async function connectWithResolution(
    request: { profile: ServerProfile; inputs: ConfigInputDefinition[] },
    values: Record<string, string>,
  ) {
    for (const input of request.inputs) {
      const value = values[input.id];
      if (input.secret && value) {
        await invoke<SecretSummary>("set_secret", {
          request: {
            id: input.id,
            label: input.description || input.id,
            value,
          },
        });
      }
    }
    await refreshSecrets();
    await connectProfile(request.profile, values);
  }

  function connectionContext(serverName: string, inputs: Record<string, string>) {
    const plainInputs = (profileInputs[serverName] ?? [])
      .filter((input) => !input.secret)
      .map((input) => input.id);
    return { inputs, plainInputs };
  }

  async function connectProfile(
    profile: ServerProfile,
    inputs: Record<string, string>,
    useDynamicRegistration = false,
  ) {
    setResolutionRequest(null);
    setConnectingNames((current) => ({ ...current, [profile.name]: true }));
    setOauthRequiredNames((current) => {
      if (!current[profile.name]) return current;
      const next = { ...current };
      delete next[profile.name];
      return next;
    });
    clearConnectionError(profile.name);
    const { plainInputs } = connectionContext(profile.name, inputs);
    setEnteredInputs((current) => ({
      ...current,
      [profile.name]: Object.fromEntries(
        Object.entries(inputs).filter(([id]) => plainInputs.includes(id)),
      ),
    }));
    try {
      let snapshot: ConnectionSnapshot;
      try {
        snapshot = await invoke<ConnectionSnapshot>("connect_server", {
          profile,
          context: connectionContext(profile.name, inputs),
        });
      } catch (error) {
        if (!isAuthorizationRequired(error)) {
          throw error;
        }
        setOauthRequiredNames((current) => ({ ...current, [profile.name]: true }));
        try {
          await loginWithOAuth(profile, inputs, useDynamicRegistration);
        } catch (loginError) {
          if (!useDynamicRegistration && isCancelled(loginError) && profileHasClientMetadataUrl(profile)) {
            setOauthDcrFallbackInputs((current) => ({ ...current, [profile.name]: inputs }));
          }
          throw loginError;
        }
        snapshot = await invoke<ConnectionSnapshot>("connect_server", {
          profile,
          context: connectionContext(profile.name, inputs),
        });
      }
      setOauthRequiredNames((current) => {
        if (!current[profile.name]) return current;
        const next = { ...current };
        delete next[profile.name];
        return next;
      });
      forgetKept(profile.name, "result");
      setConnections((current) => ({
        ...current,
        [profile.name]: snapshot,
      }));
      setOauthDcrFallbackInputs((current) => {
        if (!(profile.name in current)) return current;
        const next = { ...current };
        delete next[profile.name];
        return next;
      });
      await refreshProtocolCount(profile.name);
      if (selectedNameRef.current === profile.name) {
        setActiveTab(snapshot.tools.length > 0 ? "tools" : "overview");
      }
    } catch (error) {
      if (!isCancelled(error)) reportConnectionError(profile.name, error);
      await refreshProtocolCount(profile.name);
    } finally {
      setConnectingNames((current) => omit(current, profile.name));
    }
  }

  async function loginWithOAuth(
    profile: ServerProfile,
    inputs: Record<string, string>,
    useDynamicRegistration = false,
  ) {
    if (!isTauriRuntime()) {
      throw new Error("OAuth login requires the MCP Examiner desktop runtime.");
    }
    setOauthLoginName(profile.name);
    try {
      await invoke("oauth_login", {
        request: {
          profile,
          context: connectionContext(profile.name, inputs),
          useDynamicRegistration,
        },
      });
    } finally {
      setOauthLoginName(null);
    }
  }

  async function loginSelectedWithOAuth() {
    await connectSelected();
  }

  async function retryOAuthWithDynamicRegistration() {
    if (!selectedProfile) return;
    const inputs = oauthDcrFallbackInputs[selectedProfile.name];
    if (!inputs) return;
    await connectProfile(selectedProfile, inputs, true);
  }

  async function cancelOAuthLogin() {
    if (!selectedProfile || oauthLoginName !== selectedProfile.name || !isTauriRuntime()) return;
    try {
      await invoke("oauth_cancel", {
        request: { serverName: selectedProfile.name },
      });
    } catch (error) {
      reportError("Could not cancel the login", error);
    }
  }

  async function closeConnection(serverName: string) {
    try {
      await invoke("disconnect_server", { request: { serverName } });
    } catch (error) {
      reportError(`Could not disconnect ${serverName} cleanly`, error);
    }
    // The session is gone even if the server did not stop cleanly.
    setConnections((current) => omit(current, serverName));
  }

  async function disconnectSelected() {
    if (!selectedProfile || !selectedConnection) return;
    clearConnectionError(selectedProfile.name);
    await closeConnection(selectedProfile.name);
    await refreshProtocolCount(selectedProfile.name);
    setActiveTab("overview");
  }

  async function refreshProtocolCount(serverName: string) {
    try {
      const events = await invoke<ProtocolEvent[]>("session_events", {
        request: { serverName },
      });
      setProtocolCounts((current) => ({ ...current, [serverName]: events.length }));
    } catch {
      setProtocolCounts((current) => ({ ...current, [serverName]: 0 }));
    }
  }

  function updateTestRun(serverName: string, update: TestRunStateUpdate) {
    setTestRuns((current) => {
      const existing = current[serverName] ?? emptyTestRunState();
      const next = typeof update === "function" ? update(existing) : update;
      return { ...current, [serverName]: next };
    });
  }

  return (
    <>
      <div className="app-shell" data-font-scale={fontScale}>
        <Titlebar
          appInfo={appInfo}
          fontScale={fontScale}
          recentConfigs={recentConfigs}
          onFontScaleChange={setFontScale}
          onSelectConfig={(path) => void loadWorkspaceConfig(path)}
          onOpenConfig={() => void openWorkspaceConfig()}
        />

        <ServerRail
          profiles={profiles}
          filteredProfiles={filteredProfiles}
          selectedName={selectedName}
          connections={connections}
          configDirty={configDirty}
          query={query}
          onQueryChange={setQuery}
          onSelect={(name) => {
            setSelectedName(name);
            setActiveTab("overview");
          }}
          onOpenConfig={openWorkspaceConfig}
          onSaveConfig={saveWorkspaceConfig}
          onSaveConfigAs={() => saveWorkspaceConfig(true)}
          onAddServer={() => setServerEditor({ originalName: null, draft: emptyServerDraft() })}
          onPasteConfig={() => setShowImport(true)}
          onOpenSecrets={openSecrets}
        />

        <main className="workspace">
          {selectedProfile ? (
            <>
            <ServerHeader
              profile={selectedProfile}
              connection={selectedConnection}
              canConnect={isTauriRuntime()}
              connecting={connectingNames[selectedProfile.name] === true}
              oauthRequired={oauthRequiredNames[selectedProfile.name] === true}
              oauthDynamicFallback={Boolean(oauthDcrFallbackInputs[selectedProfile.name])}
              oauthLoggingIn={oauthLoginName === selectedProfile.name}
              protocolVersions={appInfo.protocolVersions}
              onEdit={() => setServerEditor({ originalName: selectedProfile.name, draft: profileDraft(selectedProfile) })}
              onRemove={() => void removeSelected()}
              onProtocolChange={updateProtocol}
              onOAuthLogin={loginSelectedWithOAuth}
              onOAuthDynamicFallback={() => void retryOAuthWithDynamicRegistration()}
              onOAuthCancel={() => void cancelOAuthLogin()}
              onConnect={connectSelected}
              onDisconnect={disconnectSelected}
            />

            <WorkspaceTabs
              activeTab={activeTab}
              tabCounts={tabCounts}
              tabProblems={tabProblems}
              onSelect={setActiveTab}
            />

            <section className="workspace-content">
              {discoveryErrors.map(({ primitive, message }) => (
                <ProblemBanner key={primitive} title={discoveryErrorTitle(primitive)} message={message} />
              ))}
              {activeTab === "overview" ? (
                <Overview
                  profile={selectedProfile}
                  connection={selectedConnection}
                  connectionError={selectedError}
                />
              ) : activeTab === "tools" && selectedConnection ? (
                <ToolsPanel
                  serverName={selectedProfile.name}
                  failed={discoveryErrors.length > 0}
                  tools={selectedConnection.tools}
                  onActivity={() => refreshProtocolCount(selectedProfile.name)}
                />
              ) : activeTab === "resources" && selectedConnection ? (
                <ResourcesPanel
                  serverName={selectedProfile.name}
                  failed={discoveryErrors.length > 0}
                  resources={selectedConnection.resources}
                  templates={selectedConnection.resourceTemplates}
                  onActivity={() => refreshProtocolCount(selectedProfile.name)}
                />
              ) : activeTab === "prompts" && selectedConnection ? (
                <PromptsPanel
                  serverName={selectedProfile.name}
                  failed={discoveryErrors.length > 0}
                  prompts={selectedConnection.prompts}
                  onActivity={() => refreshProtocolCount(selectedProfile.name)}
                />
              ) : activeTab === "tests" && selectedTestDocument ? (
                <AutomationPanel
                  profile={selectedProfile}
                  snapshot={selectedConnection}
                  context={connectionContext(selectedProfile.name, enteredInputs[selectedProfile.name] ?? {})}
                  document={selectedTestDocument}
                  runState={selectedTestRun ?? emptyTestRunState()}
                  onDocumentChange={(document) =>
                    setTestDocuments((current) => ({
                      ...current,
                      [selectedProfile.name]: document,
                    }))
                  }
                  onCountChange={(count) =>
                    setTestCounts((current) => ({
                      ...current,
                      [selectedProfile.name]: count,
                    }))
                  }
                  onRunStateChange={(update) => updateTestRun(selectedProfile.name, update)}
                  onRunComplete={() =>
                    void refreshProtocolCount(selectedProfile.name).then(() =>
                      setConnections((current) => {
                        const next = { ...current };
                        delete next[selectedProfile.name];
                        return next;
                      }),
                    )
                  }
                />
              ) : activeTab === "protocol" ? (
                <ProtocolPanel
                  serverName={selectedProfile.name}
                  connected={Boolean(selectedConnection)}
                />
              ) : activeTab === "network" ? (
                <NetworkPanel
                  serverName={selectedProfile.name}
                  connected={Boolean(selectedConnection)}
                />
              ) : activeTab === "console" ? (
                <ConsolePanel
                  profile={selectedProfile}
                  connected={Boolean(selectedConnection)}
                  connectionError={selectedError}
                  onClearError={() => clearConnectionError(selectedProfile.name)}
                />
              ) : (
                <DisconnectedPanel tab={activeTab} />
              )}
            </section>
            </>
          ) : (
            <EmptyWorkspace
              recentConfigs={recentConfigs}
              onSelectConfig={(path) => void loadWorkspaceConfig(path)}
              onImport={() => setShowImport(true)}
            />
          )}
        </main>
      </div>

      {showImport && (
        <ImportDialog
          content={importContent}
          path={importFile?.path ?? null}
          source={importSource}
          result={importResult}
          error={importError}
          isImporting={isImporting}
          onContentChange={(content) => {
            setImportContent(content);
            setImportResult(null);
          }}
          onLoad={loadConfigFile}
          onSave={saveConfigFile}
          onSourceChange={(source) => {
            setImportSource(source);
            setImportResult(null);
          }}
          onPreview={previewImport}
          onAccept={acceptImport}
          onClose={() => {
            setShowImport(false);
            setImportResult(null);
            setImportError(null);
          }}
        />
      )}
      {serverEditor && (
        <ServerDialog
          state={serverEditor}
          protocolVersions={appInfo.protocolVersions}
          secrets={secrets}
          onChange={setServerEditor}
          onSave={saveServerDraft}
          onClose={() => setServerEditor(null)}
        />
      )}
      {showSecrets && (
        <SecretsDialog
          secrets={secrets}
          oauthCredentials={oauthCredentials}
          error={secretError}
          onChanged={refreshSecrets}
          onClose={() => setShowSecrets(false)}
        />
      )}
      {trustRequest && (
        <TrustDialog
          profile={trustRequest}
          onTrust={() => void trustAndConnect(trustRequest)}
          onClose={() => setTrustRequest(null)}
        />
      )}

      {resolutionRequest && (
        <ResolutionDialog
          serverName={resolutionRequest.profile.name}
          inputs={resolutionRequest.inputs}
          storedSecretIds={resolutionRequest.storedSecretIds}
          onConnect={(values) => connectWithResolution(resolutionRequest, values)}
          onClose={() => setResolutionRequest(null)}
        />
      )}
      {notice && (
        <NoticeToast
          notice={notice}
          onShowDetails={(serverName) => {
            setSelectedName(serverName);
            setActiveTab("console");
            setNotice(null);
          }}
          onDismiss={() => setNotice(null)}
        />
      )}
      <ConfirmDialog />
    </>
  );
}

export default App;
