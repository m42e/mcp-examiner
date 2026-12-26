import { useState } from "react";
import { ArrowDownAZ, LoaderCircle, Maximize2, Minimize2, Play, Search, WrapText, Wrench } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { ToolSummary } from "../../contracts";
import { parseArguments, type ArgumentsDraft } from "../../lib/arguments";
import { errorReport } from "../../lib/errors";
import { noOutcome, runningOutcome, useKept } from "../../lib/kept";
import { schemaObjectInitial } from "../../lib/schema";
import { ArgumentsEditor } from "../primitives/ArgumentsEditor";
import { CancelButton } from "../primitives/CancelButton";
import { ErrorMessage } from "../primitives/ErrorMessage";
import { MarkdownText } from "../primitives/MarkdownText";
import { ResultViewer } from "../primitives/ResultViewer";

type ToolSort = "default" | "name-asc" | "name-desc";

export function ToolsPanel({
  serverName,
  failed,
  tools,
  onActivity,
}: {
  serverName: string;
  /** The server advertised them, but listing them failed. */
  failed: boolean;
  tools: ToolSummary[];
  onActivity: () => Promise<void>;
}) {
  const [selectedName, setSelectedName] = useKept("draft", serverName, ["tools"], tools[0]?.name ?? "");
  const [toolQuery, setToolQuery] = useKept("draft", serverName, ["tools", "query"], "");
  const [toolSort, setToolSort] = useKept<ToolSort>("draft", serverName, ["tools", "sort"], "default");
  const [renderMarkdown, setRenderMarkdown] = useState(true);
  const [schemaExpanded, setSchemaExpanded] = useState(false);
  const [schemaWrapped, setSchemaWrapped] = useState(false);

  const selectedTool =
    tools.find((tool) => tool.name === selectedName) ?? tools[0] ?? null;
  // Arguments do not fit any more when the server changes the schema.
  const toolPath = ["tool", selectedTool?.name ?? "", JSON.stringify(selectedTool?.inputSchema ?? null)];
  const initialDraft: ArgumentsDraft = { value: schemaObjectInitial(selectedTool?.inputSchema), json: null };
  const [draft, setDraft] = useKept("draft", serverName, toolPath, initialDraft);
  const [{ isRunning, result, error }, setOutcome] = useKept("result", serverName, toolPath, noOutcome);
  const normalizedToolQuery = toolQuery.trim().toLowerCase();
  const visibleTools = tools
    .filter((tool) => {
      if (!normalizedToolQuery) return true;
      return [tool.name, tool.title ?? "", tool.description ?? ""]
        .join(" ")
        .toLowerCase()
        .includes(normalizedToolQuery);
    })
    .slice();

  if (toolSort !== "default") {
    visibleTools.sort((left, right) => {
      const comparison = left.name.localeCompare(right.name, undefined, { sensitivity: "base" });
      return toolSort === "name-asc" ? comparison : -comparison;
    });
  }

  async function runTool() {
    if (!selectedTool) return;
    setOutcome(runningOutcome);
    try {
      const result = await invoke<unknown>("call_tool", {
        request: {
          serverName,
          toolName: selectedTool.name,
          arguments: parseArguments(draft),
        },
      });
      setOutcome({ ...noOutcome, result });
    } catch (toolError) {
      setOutcome({ ...noOutcome, error: errorReport(toolError) });
    }
    await onActivity();
  }

  const toolFailed =
    typeof result === "object" && result !== null && (result as { isError?: unknown }).isError === true;

  if (!selectedTool) {
    return (
      <div className="disconnected-panel">
        <Wrench size={28} />
        <h2>{failed ? "Tools could not be loaded" : "No tools advertised"}</h2>
      </div>
    );
  }

  return (
    <div className="tools-workbench">
      <aside className="tool-list-panel">
        <div className="tool-list-heading">
          <span>Available tools</span>
          <strong>{tools.length}</strong>
        </div>
        <div className="tool-list-controls">
          <label className="tool-search">
            <Search size={14} aria-hidden="true" />
            <input
              type="search"
              aria-label="Filter tools"
              value={toolQuery}
              onChange={(event) => setToolQuery(event.currentTarget.value)}
              placeholder="Filter tools"
            />
          </label>
          <label className="tool-sort">
            <ArrowDownAZ size={13} aria-hidden="true" />
            <span>Sort</span>
            <select
              aria-label="Sort tools"
              value={toolSort}
              onChange={(event) => setToolSort(event.currentTarget.value as ToolSort)}
            >
              <option value="default">Default</option>
              <option value="name-asc">Name A-Z</option>
              <option value="name-desc">Name Z-A</option>
            </select>
          </label>
        </div>
        <div className="tool-list">
          {visibleTools.length > 0 ? visibleTools.map((tool) => (
            <button
              key={tool.name}
              className={tool.name === selectedTool.name ? "tool-active" : ""}
              type="button"
              onClick={() => setSelectedName(tool.name)}
            >
              <Wrench size={14} />
              <span>
                <strong>{tool.title ?? tool.name}</strong>
                <small>{tool.name}</small>
              </span>
            </button>
          )) : (
            <div className="tool-list-empty">
              <Search size={16} />
              <span>No matching tools</span>
            </div>
          )}
        </div>
      </aside>

      <section className="tool-detail">
        <header className="tool-detail-header">
          <div>
            <span className="eyebrow">Tool</span>
            <h2>{selectedTool.title ?? selectedTool.name}</h2>
            <code>{selectedTool.name}</code>
          </div>
          <div className="tool-markdown-control">
            <span>Descriptions</span>
            <button
              className="markdown-toggle"
              type="button"
              aria-label={renderMarkdown ? "Disable formatted descriptions" : "Enable formatted descriptions"}
              aria-pressed={renderMarkdown}
              title={renderMarkdown ? "Show descriptions as plain text" : "Format descriptions as Markdown"}
              onClick={() => setRenderMarkdown((enabled) => !enabled)}
            >
              <span className="markdown-toggle-track" aria-hidden="true">
                <span />
              </span>
              {renderMarkdown ? "Formatted" : "Plain text"}
            </button>
          </div>
        </header>
        {selectedTool.description && (
          <MarkdownText
            value={selectedTool.description}
            renderMarkdown={renderMarkdown}
            className="tool-description"
            plainTag="p"
          />
        )}

        <div className={`tool-editor-grid${schemaExpanded ? " schema-expanded" : ""}`}>
          <ArgumentsEditor
            key={selectedTool.name}
            schema={selectedTool.inputSchema}
            draft={draft}
            edited={draft !== initialDraft}
            renderMarkdown={renderMarkdown}
            onChange={setDraft}
            onReset={() => setDraft(undefined)}
          />
          <section className="tool-schema">
            <header className="tool-schema-header">
              <span>Input schema</span>
              <div className="tool-schema-actions">
                <button
                  className="icon-button"
                  type="button"
                  aria-label={schemaExpanded ? "Restore input schema" : "Expand input schema"}
                  aria-expanded={schemaExpanded}
                  title={schemaExpanded ? "Restore input schema" : "Expand input schema"}
                  onClick={() => setSchemaExpanded((expanded) => !expanded)}
                >
                  {schemaExpanded ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
                </button>
                <button
                  className="icon-button"
                  type="button"
                  aria-label={schemaWrapped ? "Disable input schema wrapping" : "Enable input schema wrapping"}
                  aria-pressed={schemaWrapped}
                  title={schemaWrapped ? "Disable input schema wrapping" : "Enable input schema wrapping"}
                  onClick={() => setSchemaWrapped((wrapped) => !wrapped)}
                >
                  <WrapText size={14} />
                </button>
              </div>
            </header>
            <pre className={schemaWrapped ? "schema-pre-wrapped" : ""}>{JSON.stringify(selectedTool.inputSchema, null, 2)}</pre>
          </section>
        </div>

        <div className="tool-run-row">
          <button
            className="primary-button"
            type="button"
            onClick={runTool}
            disabled={isRunning}
          >
            {isRunning ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <Play size={15} fill="currentColor" />
            )}
            {isRunning ? "Running" : "Run tool"}
          </button>
          {isRunning && <CancelButton serverName={serverName} />}
        </div>

        {(result !== null || error) && (
          <section className={`tool-result ${error || toolFailed ? "tool-result-error" : ""}`}>
            <span>{error ? "Error" : toolFailed ? "The tool reported an error" : "Result"}</span>
            {error ? <ErrorMessage error={error} /> : <ResultViewer value={result} />}
          </section>
        )}
      </section>
    </div>
  );
}
