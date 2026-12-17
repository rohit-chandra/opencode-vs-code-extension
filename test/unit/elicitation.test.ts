import { describe, expect, it } from 'vitest';
import { formFields, formOutcome, formRequest, initialValues, validateForm } from '../../src/shared/elicitation';

/** What the mock MCP server's `book` tool asks for (test/fixtures/mock-mcp.mjs). */
const BOOK_SCHEMA = {
  type: 'object',
  properties: {
    name: { type: 'string', title: 'Your name', minLength: 2, maxLength: 40 },
    email: { type: 'string', title: 'Email', format: 'email', description: 'For the confirmation' },
    guests: { type: 'integer', title: 'Guests', minimum: 1, maximum: 12, default: 2 },
    when: { type: 'string', title: 'Date', format: 'date' },
    seating: { type: 'string', title: 'Seating', enum: ['in', 'out'], enumNames: ['Inside', 'Outside'] },
    highChair: { type: 'boolean', title: 'High chair', default: false },
  },
  required: ['name', 'email', 'guests'],
};
describe('MCP elicitation forms', () => {
  it('turns a schema into fields, in its order, with labels, limits and defaults', () => {
    const fields = formFields(BOOK_SCHEMA)!;
    expect(fields.map((f) => [f.name, f.kind, f.label, f.required])).toEqual([
      ['name', 'text', 'Your name', true],
      ['email', 'text', 'Email', true],
      ['guests', 'integer', 'Guests', true],
      ['when', 'text', 'Date', false],
      ['seating', 'enum', 'Seating', false],
      ['highChair', 'boolean', 'High chair', false],
    ]);
    expect(fields[0]).toMatchObject({ minLength: 2, maxLength: 40 });
    expect(fields[1]).toMatchObject({ format: 'email', description: 'For the confirmation' });
    expect(fields[2]).toMatchObject({ minimum: 1, maximum: 12, default: 2 });
    expect(fields[3].format).toBe('date');
    expect(fields[4].options).toEqual([
      { value: 'in', label: 'Inside' },
      { value: 'out', label: 'Outside' },
    ]);
    expect(initialValues(fields)).toEqual({ name: '', email: '', guests: '2', when: '', seating: '', highChair: false });
  });

  it('reads titled options (oneOf with const) and falls back to the property name as the label', () => {
    expect(formFields({ type: 'object', properties: { size: { type: 'string', oneOf: [{ const: 's', title: 'Small' }, { const: 'l', title: 'Large' }] }, n: { type: 'number' } } })).toEqual([
      { name: 'size', label: 'size', required: false, kind: 'enum', options: [{ value: 's', label: 'Small' }, { value: 'l', label: 'Large' }] },
      { name: 'n', label: 'n', required: false, kind: 'number' },
    ]);
  });

  it('refuses what the spec does not allow: nested objects, arrays, a schema that is not an object', () => {
    expect(formFields({ type: 'object', properties: { a: { type: 'object', properties: {} } } })).toBeUndefined();
    expect(formFields({ type: 'object', properties: { a: { type: 'array', items: { type: 'string' } } } })).toBeUndefined();
    expect(formFields({ type: 'string' })).toBeUndefined();
    expect(formFields(null)).toBeUndefined();
    expect(formFields({ type: 'object' })).toEqual([]);
    expect(formRequest('srv', { message: 'x', requestedSchema: { type: 'string' } })).toBeUndefined();
    expect(formRequest('srv', { requested_schema: { type: 'object', properties: {} } }, 'call_1')).toEqual({ server: 'srv', message: 'srv asks for some details.', fields: [], callId: 'call_1' });
  });

  it('checks required fields, types, limits and formats, and says what is wrong in plain words', () => {
    const fields = formFields(BOOK_SCHEMA)!;
    expect(validateForm(fields, initialValues(fields)).errors).toEqual({ name: 'Required.', email: 'Required.' });
    const bad = validateForm(fields, { name: 'A', email: 'ann@', guests: '2.5', when: '2026-13-45', seating: 'roof', highChair: false });
    expect(bad.content).toBeUndefined();
    expect(bad.errors).toEqual({
      name: 'At least 2 characters.',
      email: 'Enter an email address, like name@example.com.',
      guests: 'Enter a whole number.',
      when: 'Enter a date as YYYY-MM-DD.',
      seating: 'Choose one of the options.',
    });
    expect(validateForm(fields, { name: 'Ann', email: 'a@b.co', guests: '40', when: '', seating: '', highChair: false }).errors).toEqual({ guests: 'At most 12.' });
    expect(validateForm(fields, { name: 'Ann', email: 'a@b.co', guests: 'x', when: '', seating: '', highChair: false }).errors).toEqual({ guests: 'Enter a number.' });
  });

  it('sends numbers as numbers and leaves empty optional fields out', () => {
    const fields = formFields(BOOK_SCHEMA)!;
    expect(validateForm(fields, { name: ' Ann ', email: 'ann@example.com', guests: '3', when: '2026-12-24', seating: 'out', highChair: true })).toEqual({ errors: {}, content: { name: 'Ann', email: 'ann@example.com', guests: 3, when: '2026-12-24', seating: 'out', highChair: true } });
    expect(validateForm(fields, { name: 'Ann', email: 'ann@example.com', guests: '3', when: '', seating: '', highChair: false }).content).toEqual({ name: 'Ann', email: 'ann@example.com', guests: 3, highChair: false });
  });

  it('checks addresses and date-times', () => {
    const fields = formFields({ type: 'object', properties: { site: { type: 'string', format: 'uri' }, at: { type: 'string', format: 'date-time' } }, required: ['site', 'at'] })!;
    expect(validateForm(fields, { site: 'example.com', at: 'tomorrow' }).errors).toEqual({ site: 'Enter a full address, like https://example.com.', at: 'Enter a date and time, like 2026-12-17T09:30.' });
    expect(validateForm(fields, { site: 'https://example.com/x', at: '2026-12-17T09:30' }).content).toEqual({ site: 'https://example.com/x', at: '2026-12-17T09:30' });
  });

  it('describes the outcome without the values', () => {
    expect(formOutcome('jira', { action: 'accept', content: { secret: 'x' } })).toBe('Sent the details jira asked for.');
    expect(formOutcome('jira', { action: 'decline' })).toBe('Declined to give jira the details it asked for.');
    expect(formOutcome('jira', { action: 'cancel' })).toBe('Cancelled the request from jira.');
  });
});
