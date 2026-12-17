/**
 * MCP elicitation: a server asks the user for input in the middle of a tool call
 * (`elicitation/create`, MCP spec 2025-06-18). The request carries a message and a flat JSON
 * schema of primitive fields; the chat draws it as a form, checks what was typed against the
 * schema, and answers with `accept` and the content, `decline` or `cancel`.
 *
 * Pure: used by the engines (to turn a request into a `FormRequest`) and by the webview (to
 * draw and check the form).
 */

export type FormFieldKind = 'text' | 'number' | 'integer' | 'boolean' | 'enum';

export interface FormField {
  /** The property's name in the schema: the key of the answer. */
  name: string;
  label: string;
  description?: string;
  required: boolean;
  kind: FormFieldKind;
  format?: 'email' | 'uri' | 'date' | 'date-time';
  minLength?: number;
  maxLength?: number;
  minimum?: number;
  maximum?: number;
  /** For `enum`: the values and how they are shown. */
  options?: { value: string; label: string }[];
  default?: string | number | boolean;
}

export interface FormRequest {
  /** The MCP server that asks. */
  server: string;
  message: string;
  fields: FormField[];
  /** The tool call that was running when the server asked, when known. */
  callId?: string;
}

/** What the user did with the form; the MCP result as it goes back to the server. */
export interface FormReply {
  action: 'accept' | 'decline' | 'cancel';
  content?: Record<string, string | number | boolean>;
}

/** What the form holds while it is filled in: text as typed, checkboxes as booleans. */
export type FormValues = Record<string, string | boolean>;

const MAX_FIELDS = 30;
const clip = (v: unknown, max: number): string | undefined => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max) : undefined);
const num = (v: unknown): number | undefined => (typeof v === 'number' && Number.isFinite(v) ? v : undefined);
const FORMATS = new Set(['email', 'uri', 'date', 'date-time']);

/**
 * The fields of an elicitation schema, in the schema's order. `undefined` when the schema
 * is not one the spec allows (not an object, or a property that is not a primitive), so the
 * caller can decline instead of drawing half a form.
 */
export function formFields(schema: unknown): FormField[] | undefined {
  if (!schema || typeof schema !== 'object') return undefined;
  const s = schema as { type?: unknown; properties?: unknown; required?: unknown };
  if (s.type !== undefined && s.type !== 'object') return undefined;
  const props = s.properties && typeof s.properties === 'object' ? (s.properties as Record<string, unknown>) : {};
  const required = new Set(Array.isArray(s.required) ? s.required.filter((r): r is string => typeof r === 'string') : []);
  const out: FormField[] = [];
  for (const [name, raw] of Object.entries(props).slice(0, MAX_FIELDS)) {
    if (!raw || typeof raw !== 'object') return undefined;
    const p = raw as Record<string, unknown>;
    const field: FormField = { name, label: clip(p.title, 120) ?? name, required: required.has(name), kind: 'text' };
    const description = clip(p.description, 500);
    if (description) field.description = description;
    const titled = Array.isArray(p.oneOf) ? (p.oneOf as { const?: unknown; title?: unknown }[]).filter((o) => o && typeof o.const === 'string') : [];
    if ((p.type === 'string' || p.type === undefined) && (Array.isArray(p.enum) || titled.length > 0)) {
      field.kind = 'enum';
      if (titled.length > 0) field.options = titled.map((o) => ({ value: o.const as string, label: clip(o.title, 120) ?? (o.const as string) }));
      else {
        const names = Array.isArray(p.enumNames) ? p.enumNames : [];
        field.options = (p.enum as unknown[]).filter((v): v is string => typeof v === 'string').map((v, i) => ({ value: v, label: clip(names[i], 120) ?? v }));
      }
      if (field.options.length === 0) return undefined;
      if (typeof p.default === 'string' && field.options.some((o) => o.value === p.default)) field.default = p.default;
    } else if (p.type === 'string') {
      if (typeof p.format === 'string' && FORMATS.has(p.format)) field.format = p.format as FormField['format'];
      if (num(p.minLength) !== undefined) field.minLength = num(p.minLength);
      if (num(p.maxLength) !== undefined) field.maxLength = num(p.maxLength);
      if (typeof p.default === 'string') field.default = p.default;
    } else if (p.type === 'number' || p.type === 'integer') {
      field.kind = p.type;
      if (num(p.minimum) !== undefined) field.minimum = num(p.minimum);
      if (num(p.maximum) !== undefined) field.maximum = num(p.maximum);
      if (num(p.default) !== undefined) field.default = num(p.default);
    } else if (p.type === 'boolean') {
      field.kind = 'boolean';
      if (typeof p.default === 'boolean') field.default = p.default;
    } else return undefined;
    out.push(field);
  }
  return out;
}

/** A form request from an MCP server's `elicitation/create` params; `undefined` when it cannot be drawn. */
export function formRequest(server: string, params: { message?: unknown; requestedSchema?: unknown; requested_schema?: unknown }, callId?: string): FormRequest | undefined {
  const fields = formFields(params.requestedSchema ?? params.requested_schema);
  if (!fields) return undefined;
  const req: FormRequest = { server, message: clip(params.message, 2000) ?? `${server} asks for some details.`, fields };
  if (callId) req.callId = callId;
  return req;
}

/** What the form starts with: each field's default, empty otherwise. */
export function initialValues(fields: readonly FormField[]): FormValues {
  const out: FormValues = {};
  for (const f of fields) out[f.name] = f.kind === 'boolean' ? f.default === true : f.default === undefined ? '' : String(f.default);
  return out;
}

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
const DATE = /^\d{4}-\d{2}-\d{2}$/;
const DATE_TIME = /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function validDate(text: string): boolean {
  const d = new Date(text.length === 10 ? `${text}T00:00:00Z` : text);
  return !Number.isNaN(d.getTime());
}

function validUri(text: string): boolean {
  try {
    return !!new URL(text).protocol;
  } catch {
    return false;
  }
}

/**
 * Check what was typed against the schema. `errors` maps a field's name to what is wrong with
 * it, in plain words; with none, `content` is the answer to send (numbers as numbers, empty
 * optional fields left out).
 */
export function validateForm(fields: readonly FormField[], values: FormValues): { errors: Record<string, string>; content?: Record<string, string | number | boolean> } {
  const errors: Record<string, string> = {};
  const content: Record<string, string | number | boolean> = {};
  for (const f of fields) {
    const v = values[f.name];
    if (f.kind === 'boolean') {
      if (typeof v === 'boolean') content[f.name] = v;
      else if (f.required) content[f.name] = false;
      continue;
    }
    const text = typeof v === 'string' ? v.trim() : '';
    if (!text) {
      if (f.required) errors[f.name] = f.kind === 'enum' ? 'Choose one.' : 'Required.';
      continue;
    }
    if (f.kind === 'enum') {
      if (!f.options?.some((o) => o.value === text)) errors[f.name] = 'Choose one of the options.';
      else content[f.name] = text;
      continue;
    }
    if (f.kind === 'number' || f.kind === 'integer') {
      const n = Number(text);
      if (!Number.isFinite(n)) errors[f.name] = 'Enter a number.';
      else if (f.kind === 'integer' && !Number.isInteger(n)) errors[f.name] = 'Enter a whole number.';
      else if (f.minimum !== undefined && n < f.minimum) errors[f.name] = `At least ${f.minimum}.`;
      else if (f.maximum !== undefined && n > f.maximum) errors[f.name] = `At most ${f.maximum}.`;
      else content[f.name] = n;
      continue;
    }
    if (f.minLength !== undefined && text.length < f.minLength) errors[f.name] = `At least ${f.minLength} characters.`;
    else if (f.maxLength !== undefined && text.length > f.maxLength) errors[f.name] = `At most ${f.maxLength} characters.`;
    else if (f.format === 'email' && !EMAIL.test(text)) errors[f.name] = 'Enter an email address, like name@example.com.';
    else if (f.format === 'uri' && !validUri(text)) errors[f.name] = 'Enter a full address, like https://example.com.';
    else if (f.format === 'date' && !(DATE.test(text) && validDate(text))) errors[f.name] = 'Enter a date as YYYY-MM-DD.';
    else if (f.format === 'date-time' && !(DATE_TIME.test(text) && validDate(text))) errors[f.name] = 'Enter a date and time, like 2026-12-17T09:30.';
    else content[f.name] = text;
  }
  return Object.keys(errors).length > 0 ? { errors } : { errors, content };
}

/** One line for the tool step and the log: what happened to the form (never the values). */
export function formOutcome(server: string, reply: FormReply): string {
  if (reply.action === 'accept') return `Sent the details ${server} asked for.`;
  if (reply.action === 'decline') return `Declined to give ${server} the details it asked for.`;
  return `Cancelled the request from ${server}.`;
}
