import { describe, expect, it } from 'vitest';
import { isLanguage, parseModelArgs, parseStartArgs, parseStopArgs, toFailure } from '../../src/contract';

describe('OpenHub Voice contract: start arguments', () => {
  it('accepts the minimal local call and keeps only known fields', () => {
    expect(parseStartArgs({ sessionId: 's', source: 'local', extra: 1 })).toEqual({ ok: true, value: { sessionId: 's', source: 'local' } });
  });

  it('accepts every documented field', () => {
    const r = parseStartArgs({ sessionId: 's', source: 'local', model: 'nemotron-multi', language: 'pt-BR', hotwords: [' OpenHub ', '', 'main'], useHotwords: true, autoFallback: true });
    expect(r).toEqual({ ok: true, value: { sessionId: 's', source: 'local', model: 'nemotron-multi', language: 'pt-BR', hotwords: ['OpenHub', 'main'], useHotwords: true, autoFallback: true } });
  });

  it.each([
    [undefined, 'bad_args'],
    [[], 'bad_args'],
    [{ source: 'local' }, 'bad_args'],
    [{ sessionId: '', source: 'local' }, 'bad_args'],
    [{ sessionId: 's', source: 'cloud' }, 'bad_args'],
    [{ sessionId: 's', source: 'local', model: 'whisper' }, 'unknown_model'],
    [{ sessionId: 's', source: 'local', language: 'english please' }, 'language'],
    [{ sessionId: 's', source: 'local', hotwords: 'main' }, 'bad_args'],
    [{ sessionId: 's', source: 'local', useHotwords: 'yes' }, 'bad_args'],
    [{ sessionId: 's', source: 'local', autoFallback: 1 }, 'bad_args'],
    [{ sessionId: 's', source: 'byok' }, 'bad_args'],
    [{ sessionId: 's', source: 'byok', byok: { baseUrl: 'ftp://x', model: 'm', apiKey: 'k' } }, 'bad_args'],
    [{ sessionId: 's', source: 'byok', byok: { baseUrl: 'not a url', model: 'm', apiKey: 'k' } }, 'bad_args'],
    [{ sessionId: 's', source: 'byok', byok: { baseUrl: 'https://x', apiKey: 'k' } }, 'bad_args'],
    [{ sessionId: 's', source: 'byok', byok: { baseUrl: 'https://x', model: 'm', apiKey: 'k', headers: { 'Bad Header': 'v' } } }, 'bad_args'],
    [{ sessionId: 's', source: 'byok', byok: { baseUrl: 'https://x', model: 'm', apiKey: 'k', headers: { X: 'a\r\nInjected: 1' } } }, 'bad_args'],
    [{ sessionId: 's', source: 'local', byok: { baseUrl: 'https://x', model: 'm', apiKey: 'k' } }, 'bad_args'],
  ])('refuses %j with %s', (raw, code) => {
    const r = parseStartArgs(raw);
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.error.code).toBe(code);
      expect(r.error.message.length).toBeGreaterThan(5);
    }
  });

  it('accepts a BYOK config with headers and an empty key (local servers)', () => {
    const r = parseStartArgs({ sessionId: 's', source: 'byok', byok: { baseUrl: 'http://localhost:8000/v1', model: 'whisper', apiKey: '', headers: { 'X-Org': 'a' } } });
    expect(r).toEqual({ ok: true, value: { sessionId: 's', source: 'byok', byok: { baseUrl: 'http://localhost:8000/v1', model: 'whisper', apiKey: '', headers: { 'X-Org': 'a' } } } });
  });

  it('caps hotwords at 100', () => {
    const r = parseStartArgs({ sessionId: 's', source: 'local', hotwords: Array.from({ length: 300 }, (_, i) => `w${i}`) });
    expect(r.ok && r.value.hotwords?.length).toBe(100);
  });

  it('language codes', () => {
    for (const ok of ['auto', 'en', 'de', 'pt-BR', 'zh-CN', 'haw-US', 'de_DE']) expect(isLanguage(ok), ok).toBe(true);
    for (const bad of ['', 'e', 'english', 'en-', 'en US', 3]) expect(isLanguage(bad), String(bad)).toBe(false);
  });
});

describe('OpenHub Voice contract: other commands', () => {
  it('stop', () => {
    expect(parseStopArgs({ sessionId: 's', cancel: false })).toEqual({ ok: true, value: { sessionId: 's', cancel: false } });
    expect(parseStopArgs({ sessionId: 's', cancel: true, reason: 'hidden' })).toEqual({ ok: true, value: { sessionId: 's', cancel: true, reason: 'hidden' } });
    expect(parseStopArgs({ sessionId: 's' }).ok).toBe(false);
    expect(parseStopArgs({ sessionId: 's', cancel: false, reason: 'silence' }).ok).toBe(false);
  });
  it('model ids', () => {
    expect(parseModelArgs({ id: 'moonshine-en' })).toEqual({ ok: true, value: { id: 'moonshine-en' } });
    const r = parseModelArgs({ id: 'x' });
    expect(!r.ok && r.error.code).toBe('unknown_model');
    expect(parseModelArgs(null).ok).toBe(false);
  });
  it('anything thrown becomes a plain failure object', () => {
    expect(toFailure(new Error('boom'))).toEqual({ ok: false, error: { code: 'internal', message: 'boom' } });
    expect(JSON.parse(JSON.stringify(toFailure('x', 'mic')))).toEqual({ ok: false, error: { code: 'mic', message: 'x' } });
  });
});
