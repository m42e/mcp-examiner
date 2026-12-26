import { parseArguments, type ArgumentsDraft } from "../../lib/arguments";
import { ModeToggle } from "./ModeToggle";
import { SchemaForm } from "./SchemaForm";

export function ArgumentsEditor({
  schema,
  draft,
  edited,
  renderMarkdown = false,
  className = "",
  onChange,
  onReset,
}: {
  schema: unknown;
  draft: ArgumentsDraft;
  edited: boolean;
  renderMarkdown?: boolean;
  className?: string;
  onChange: (draft: ArgumentsDraft) => void;
  onReset: () => void;
}) {
  function changeMode(raw: boolean) {
    if (raw === (draft.json !== null)) return;
    if (raw) {
      onChange({ ...draft, json: JSON.stringify(draft.value, null, 2) });
      return;
    }
    try {
      onChange({ value: parseArguments(draft), json: null });
    } catch {
      return;
    }
  }

  return (
    <section className={`schema-editor ${className}`}>
      <div className="field-heading">
        <span>Arguments</span>
        <div className="arguments-actions">
          {edited && (
            <button className="text-button" type="button" onClick={onReset}>Reset</button>
          )}
          <ModeToggle raw={draft.json !== null} onChange={changeMode} />
        </div>
      </div>
      {draft.json !== null ? (
        <textarea
          aria-label="Arguments JSON"
          value={draft.json}
          onChange={(event) => onChange({ ...draft, json: event.currentTarget.value })}
          spellCheck={false}
        />
      ) : (
        <SchemaForm
          schema={schema}
          value={draft.value}
          onChange={(value) => onChange({ value: value as Record<string, unknown>, json: null })}
          renderMarkdown={renderMarkdown}
        />
      )}
    </section>
  );
}
