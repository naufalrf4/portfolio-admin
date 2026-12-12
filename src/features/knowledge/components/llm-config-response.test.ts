import { describe, expect, it } from 'bun:test';
import { readLlmConfigResponse } from './llm-config-response';

describe('readLlmConfigResponse', () => {
  it('preserves a successful empty config for first-time setup', () => {
    expect(readLlmConfigResponse(true, 200, { success: true, data: null })).toBeNull();
  });

  it('rejects an HTTP error instead of treating it as an empty config', () => {
    expect(() =>
      readLlmConfigResponse(false, 503, {
        success: false,
        error: { message: 'Database unavailable' },
      })
    ).toThrow('Database unavailable');
  });

  it('rejects a successful envelope with no data field', () => {
    expect(() => readLlmConfigResponse(true, 200, { success: true })).toThrow(
      'Invalid AI config response.'
    );
  });
});
