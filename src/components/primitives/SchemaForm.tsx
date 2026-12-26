import { Plus, Trash2 } from "lucide-react";
import { asSchema, emptySchemaValue, schemaObjectInitial, schemaType } from "../../lib/schema";
import { MarkdownText } from "./MarkdownText";

/** Edits a value by its schema. `undefined` stands for a value that is not sent. */
export function SchemaForm({
  schema: schemaInput,
  value,
  onChange,
  renderMarkdown = false,
}: {
  schema: unknown;
  value: unknown;
  onChange: (value: unknown) => void;
  renderMarkdown?: boolean;
}) {
  const schema = asSchema(schemaInput);
  const type = schemaType(schema);

  const defaultText = schema.default === undefined ? "" : `Default: ${JSON.stringify(schema.default)}`;

  if (schema.enum?.length) {
    return (
      <select
        value={value === undefined ? "" : JSON.stringify(value)}
        onChange={(event) => onChange(event.currentTarget.value ? JSON.parse(event.currentTarget.value) : undefined)}
      >
        <option value="">{defaultText || "Not sent"}</option>
        {schema.enum.map((option) => <option key={JSON.stringify(option)} value={JSON.stringify(option)}>{String(option)}</option>)}
      </select>
    );
  }
  if (type === "object") {
    const objectValue = value && typeof value === "object" && !Array.isArray(value)
      ? value as Record<string, unknown>
      : {};
    const required = new Set(schema.required ?? []);
    const setProperty = (name: string, next: unknown) => {
      // Setting the first property of an optional object adds the required ones.
      const base = value === undefined ? schemaObjectInitial(schema) : objectValue;
      const { [name]: _, ...others } = base;
      onChange(next === undefined ? others : { ...base, [name]: next });
    };
    return (
      <div className="schema-fields">
        {Object.entries(schema.properties ?? {}).map(([name, property]) => (
          <label className="schema-field" key={name}>
            <span>
              {property.title ?? name}{required.has(name) && <b> *</b>}
              {objectValue[name] === undefined && <em>{required.has(name) ? "Missing" : "Not sent"}</em>}
            </span>
            {property.description && (
              <MarkdownText
                value={property.description}
                renderMarkdown={renderMarkdown}
                className="schema-field-description"
                plainTag="small"
              />
            )}
            <SchemaForm
              schema={property}
              value={objectValue[name]}
              onChange={(next) => setProperty(name, next)}
              renderMarkdown={renderMarkdown}
            />
            {/* A label belongs to the first control in it, so this comes last. */}
            {objectValue[name] !== undefined && !required.has(name) && (
              <button
                className="text-button schema-field-clear"
                type="button"
                aria-label={`Do not send ${name}`}
                onClick={() => setProperty(name, undefined)}
              >
                Clear
              </button>
            )}
          </label>
        ))}
        {Object.keys(schema.properties ?? {}).length === 0 && <span className="empty-form">No arguments</span>}
      </div>
    );
  }
  if (type === "array") {
    const values = Array.isArray(value) ? value : [];
    const itemSchema = schema.items ?? {};
    return (
      <div className="array-editor">
        {values.map((item, index) => (
          <div className="array-row" key={index}>
            <SchemaForm schema={itemSchema} value={item} onChange={(next) => onChange(values.map((current, currentIndex) => currentIndex === index ? next : current))} />
            <button className="icon-button" type="button" aria-label={`Remove item ${index + 1}`} onClick={() => onChange(values.filter((_, currentIndex) => currentIndex !== index))}><Trash2 size={14} /></button>
          </div>
        ))}
        <button className="text-button" type="button" onClick={() => onChange([...values, emptySchemaValue(itemSchema)])}><Plus size={14} /> Add item</button>
      </div>
    );
  }
  if (type === "boolean") {
    return <input type="checkbox" checked={Boolean(value ?? schema.default)} onChange={(event) => onChange(event.currentTarget.checked)} />;
  }
  if (type === "number" || type === "integer") {
    return (
      <input
        type="number"
        min={schema.minimum}
        max={schema.maximum}
        step={type === "integer" ? 1 : "any"}
        value={typeof value === "number" ? value : ""}
        placeholder={defaultText}
        onChange={(event) => {
          const next = event.currentTarget.valueAsNumber;
          onChange(Number.isNaN(next) ? undefined : next);
        }}
      />
    );
  }
  return <input type="text" value={typeof value === "string" ? value : ""} placeholder={defaultText} onChange={(event) => onChange(event.currentTarget.value)} />;
}
