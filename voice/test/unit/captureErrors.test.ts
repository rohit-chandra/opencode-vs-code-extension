import { describe, expect, it } from 'vitest';
import { cpalErrorEffect } from '../../src/engine/capture';

describe('OpenHub Voice: node-cpal stream errors', () => {
  it('keeps recording through warnings node-cpal reports on the same callback', () => {
    for (const code of ['XRUN', 'INPUT_OVERFLOW', 'DEVICE_CHANGED', 'REALTIME_DENIED', 'STREAM_CLOSED']) expect(cpalErrorEffect(code)).toBe('keep');
  });
  it('ends it for a real failure, and says which', () => {
    expect(cpalErrorEffect('PERMISSION_DENIED')).toBe('denied');
    expect(cpalErrorEffect('DEVICE_NOT_AVAILABLE')).toBe('none');
    for (const code of ['STREAM_INVALIDATED', 'BACKEND_ERROR', 'OTHER', 'DEVICE_BUSY', undefined]) expect(cpalErrorEffect(code)).toBe('mic');
  });
});
