import { FileCode2, LoaderCircle, Play } from "lucide-react";
import { invoke } from "@tauri-apps/api/core";
import type { PromptSummary } from "../../contracts";
import { parseArguments, type ArgumentsDraft } from "../../lib/arguments";
import { errorReport } from "../../lib/errors";
import { noOutcome, runningOutcome, useKept } from "../../lib/kept";
import { promptArgumentValue, promptSchema } from "../../lib/testgen";
import { ArgumentsEditor } from "../primitives/ArgumentsEditor";
import { CancelButton } from "../primitives/CancelButton";
import { ErrorMessage } from "../primitives/ErrorMessage";
import { ResultViewer } from "../primitives/ResultViewer";

export function PromptsPanel({
  serverName,
  failed,
  prompts,
  onActivity,
}: {
  serverName: string;
  /** The server advertised them, but listing them failed. */
  failed: boolean;
  prompts: PromptSummary[];
  onActivity: () => Promise<void>;
}) {
  const [selectedName, setSelectedName] = useKept("draft", serverName, ["prompts"], prompts[0]?.name ?? "");
  const selectedPrompt =
    prompts.find((prompt) => prompt.name === selectedName) ?? prompts[0];
  const promptPath = ["prompt", selectedPrompt?.name ?? "", JSON.stringify(selectedPrompt?.arguments ?? null)];
  const initialDraft: ArgumentsDraft = { value: promptArgumentValue(selectedPrompt), json: null };
  const [draft, setDraft] = useKept("draft", serverName, promptPath, initialDraft);
  const [{ isRunning, result, error }, setOutcome] = useKept("result", serverName, promptPath, noOutcome);

  async function getPrompt() {
    if (!selectedPrompt) return;
    setOutcome(runningOutcome);
    try {
      const result = await invoke<unknown>("get_prompt", {
        request: {
          serverName,
          promptName: selectedPrompt.name,
          arguments: parseArguments(draft),
        },
      });
      setOutcome({ ...noOutcome, result });
    } catch (promptError) {
      setOutcome({ ...noOutcome, error: errorReport(promptError) });
    }
    await onActivity();
  }

  if (!selectedPrompt) {
    return (
      <div className="disconnected-panel">
        <FileCode2 size={28} />
        <h2>{failed ? "Prompts could not be loaded" : "No prompts advertised"}</h2>
      </div>
    );
  }

  return (
    <div className="tools-workbench">
      <aside className="tool-list-panel">
        <div className="tool-list-heading">
          <span>Prompts</span>
          <strong>{prompts.length}</strong>
        </div>
        <div className="tool-list">
          {prompts.map((prompt) => (
            <button
              key={prompt.name}
              className={prompt.name === selectedPrompt.name ? "tool-active" : ""}
              type="button"
              onClick={() => setSelectedName(prompt.name)}
            >
              <FileCode2 size={14} />
              <span>
                <strong>{prompt.title ?? prompt.name}</strong>
                <small>{prompt.name}</small>
              </span>
            </button>
          ))}
        </div>
      </aside>

      <section className="tool-detail">
        <header className="tool-detail-header">
          <div>
            <span className="eyebrow">Prompt</span>
            <h2>{selectedPrompt.title ?? selectedPrompt.name}</h2>
            <code>{selectedPrompt.name}</code>
          </div>
        </header>
        {selectedPrompt.description && (
          <p className="tool-description">{selectedPrompt.description}</p>
        )}

        <ArgumentsEditor
          key={selectedPrompt.name}
          className="prompt-editor"
          schema={promptSchema(selectedPrompt)}
          draft={draft}
          edited={draft !== initialDraft}
          onChange={setDraft}
          onReset={() => setDraft(undefined)}
        />
        <div className="primitive-toolbar">
          <span>{selectedPrompt.arguments?.length ?? 0} arguments</span>
          {isRunning && <CancelButton serverName={serverName} />}
          <button
            className="primary-button"
            type="button"
            onClick={getPrompt}
            disabled={isRunning}
          >
            {isRunning ? (
              <LoaderCircle className="spin" size={16} />
            ) : (
              <Play size={15} fill="currentColor" />
            )}
            {isRunning ? "Loading" : "Get prompt"}
          </button>
        </div>

        {(result !== null || error) && (
          <section className={`tool-result ${error ? "tool-result-error" : ""}`}>
            <span>{error ? "Error" : "Messages"}</span>
            {error ? <ErrorMessage error={error} /> : <ResultViewer value={result} />}
          </section>
        )}
      </section>
    </div>
  );
}
