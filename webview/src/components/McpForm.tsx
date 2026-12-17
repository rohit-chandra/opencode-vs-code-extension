import { useState } from 'preact/hooks';
import { initialValues, validateForm } from '../../../src/shared/elicitation';
import type { FormField, FormValues } from '../../../src/shared/elicitation';
import type { QuestionRequest } from '../../../src/shared/types';
import { IconPlug } from '../icons';
import { send } from '../store';

/** What the input of a text field is, so the browser offers the right keyboard and picker. */
function inputType(f: FormField): 'number' | 'email' | 'url' | 'date' | 'datetime-local' | 'text' {
  if (f.kind === 'number' || f.kind === 'integer') return 'number';
  if (f.format === 'email') return 'email';
  if (f.format === 'uri') return 'url';
  if (f.format === 'date') return 'date';
  if (f.format === 'date-time') return 'datetime-local';
  return 'text';
}

/** A short hint of what a field takes, when the schema limits it. */
function limits(f: FormField): string | undefined {
  if ((f.kind === 'number' || f.kind === 'integer') && (f.minimum !== undefined || f.maximum !== undefined)) {
    if (f.minimum !== undefined && f.maximum !== undefined) return `${f.minimum} to ${f.maximum}`;
    return f.minimum !== undefined ? `at least ${f.minimum}` : `at most ${f.maximum}`;
  }
  if (f.kind === 'text' && f.maxLength !== undefined) return `up to ${f.maxLength} characters`;
  return undefined;
}

/**
 * An MCP server asks for input in the middle of a tool call (MCP elicitation): its schema as a
 * form. Send checks the fields first; Decline lets the call go on without the details; Cancel
 * the call ends it. Nothing typed here goes anywhere but to that server.
 */
export function McpFormCard({ request }: { request: QuestionRequest }) {
  const form = request.form!;
  const [values, setValues] = useState<FormValues>(() => initialValues(form.fields));
  const [errors, setErrors] = useState<Record<string, string>>({});
  const set = (name: string, value: string | boolean) => {
    setValues({ ...values, [name]: value });
    if (errors[name]) setErrors({ ...errors, [name]: '' });
  };
  const submit = () => {
    const checked = validateForm(form.fields, values);
    if (!checked.content) {
      setErrors(checked.errors);
      const first = form.fields.find((f) => checked.errors[f.name]);
      if (first) document.getElementById(`mcpf-${request.id}-${first.name}`)?.focus();
      return;
    }
    send({ type: 'formReply', requestId: request.id, action: 'accept', content: checked.content });
  };
  const failed = Object.values(errors).filter(Boolean).length;
  return (
    <div class="request mcp-form" role="dialog" aria-label={`${form.server} needs a few details`}>
      <div class="mcp-form-head">
        <span class="mcp-form-title">
          <IconPlug size={13} /> {form.server} needs a few details
        </span>
        <span class="mcp-form-tag">MCP server</span>
      </div>
      <p class="mcp-form-message">{form.message}</p>
      <form
        class="mcp-form-fields"
        noValidate
        onSubmit={(e) => {
          e.preventDefault();
          submit();
        }}
      >
        {form.fields.map((f) => {
          const id = `mcpf-${request.id}-${f.name}`;
          const error = errors[f.name];
          const hint = [f.description, limits(f)].filter(Boolean).join(' · ');
          const described = [hint ? `${id}-hint` : '', error ? `${id}-error` : ''].filter(Boolean).join(' ') || undefined;
          if (f.kind === 'boolean')
            return (
              <label key={f.name} class="mcp-field mcp-check">
                <input id={id} type="checkbox" checked={values[f.name] === true} onChange={(e) => set(f.name, (e.target as HTMLInputElement).checked)} aria-describedby={described} />
                <span>{f.label}</span>
                {hint && (
                  <span class="mcp-hint" id={`${id}-hint`}>
                    {hint}
                  </span>
                )}
              </label>
            );
          return (
            <div key={f.name} class={`mcp-field ${error ? 'invalid' : ''}`}>
              <label for={id} class="mcp-label">
                {f.label}
                {f.required && (
                  <span class="mcp-required" aria-label="required">
                    {' '}
                    *
                  </span>
                )}
              </label>
              {f.kind === 'enum' && (f.options?.length ?? 0) <= 4 ? (
                <div class="mcp-choices" role="radiogroup" aria-labelledby={id} id={id} tabIndex={-1}>
                  {f.options!.map((o) => (
                    <button type="button" key={o.value} role="radio" aria-checked={values[f.name] === o.value} class={`mcp-choice ${values[f.name] === o.value ? 'selected' : ''}`} onClick={() => set(f.name, o.value)}>
                      {o.label}
                    </button>
                  ))}
                </div>
              ) : f.kind === 'enum' ? (
                <select id={id} class="question-input" value={String(values[f.name] ?? '')} onChange={(e) => set(f.name, (e.target as HTMLSelectElement).value)} aria-invalid={!!error} aria-describedby={described}>
                  <option value="">Choose…</option>
                  {f.options!.map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </select>
              ) : (
                <input
                  id={id}
                  class="question-input"
                  type={inputType(f) as 'text'}
                  value={String(values[f.name] ?? '')}
                  step={f.kind === 'integer' ? 1 : f.kind === 'number' ? 'any' : undefined}
                  aria-invalid={!!error}
                  aria-describedby={described}
                  onInput={(e) => set(f.name, (e.target as HTMLInputElement).value)}
                />
              )}
              {hint && (
                <span class="mcp-hint" id={`${id}-hint`}>
                  {hint}
                </span>
              )}
              {error && (
                <span class="mcp-error" id={`${id}-error`} role="alert">
                  {error}
                </span>
              )}
            </div>
          );
        })}
        <div class="request-actions">
          <button type="submit" class="btn primary">
            Send
          </button>
          <button type="button" class="btn" title="The call goes on without these details" onClick={() => send({ type: 'formReply', requestId: request.id, action: 'decline' })}>
            Decline
          </button>
          <button type="button" class="btn quiet" title="Stop this tool call" onClick={() => send({ type: 'formReply', requestId: request.id, action: 'cancel' })}>
            Cancel the call
          </button>
          {failed > 0 && <span class="mcp-form-errors">{failed === 1 ? '1 field needs a fix' : `${failed} fields need a fix`}</span>}
        </div>
      </form>
      <p class="mcp-form-note">Only what you type here goes to the {form.server} server.</p>
    </div>
  );
}
