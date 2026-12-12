import { describe, expect, it } from 'bun:test';
import { DEFAULT_AGENT_CONFIG } from '@/lib/ai/agent-config';
import { readLlmConfigResponse } from './llm-config-response';

describe('readLlmConfigResponse', () => {
  it('loads saved providers and respects a disabled tool list', () => {
    const data = {
      mainProvider: 'openai-compatible' as const,
      mainBaseUrl: 'https://example.test',
      mainApiKeySet: true,
      mainModel: 'chat',
      fallbackProvider: null,
      fallbackBaseUrl: '',
      fallbackApiKeySet: false,
      fallbackModel: '',
      embeddingProvider: 'gemini' as const,
      embeddingBaseUrl: '',
      embeddingApiKeySet: true,
      embeddingModel: 'embed',
      embeddingDimension: 1536,
      typesafeApiKeySet: false,
      agentConfig: { ...DEFAULT_AGENT_CONFIG, enabledTools: [] },
    };
    expect(readLlmConfigResponse(true, 200, { success: true, data })).toEqual(data);
  });

  it('preserves a successful empty config for first-time setup', () => {
    expect(readLlmConfigResponse(true, 200, { success: true, data: null })).toBeNull();
  });

  it('rejects errors and partial records even on HTTP 200', () => {
    expect(() => readLlmConfigResponse(true, 200, { success: false, data: null })).toThrow();
    expect(() => readLlmConfigResponse(true, 200, { success: true, data: {} })).toThrow();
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
