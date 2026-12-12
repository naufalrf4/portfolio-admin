import { z } from 'zod';
import { agentConfigSchema } from '@/lib/ai/agent-config';
import { LLM_PROVIDERS } from '../constants/llm-providers';

const provider = z.enum(LLM_PROVIDERS.map(({ value }) => value));
const savedConfig = z.object({
  mainProvider: provider,
  mainBaseUrl: z.string(),
  mainApiKeySet: z.boolean(),
  mainModel: z.string(),
  fallbackProvider: provider.nullable(),
  fallbackBaseUrl: z.string(),
  fallbackApiKeySet: z.boolean(),
  fallbackModel: z.string(),
  embeddingProvider: provider,
  embeddingBaseUrl: z.string(),
  embeddingApiKeySet: z.boolean(),
  embeddingModel: z.string(),
  embeddingDimension: z.number().int().positive(),
  typesafeApiKeySet: z.boolean(),
  agentConfig: agentConfigSchema,
});

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readLlmConfigResponse(
  ok: boolean,
  status: number,
  payload: unknown,
) {
  if (!isRecord(payload)) {
    throw new Error(`Invalid AI config response (${status}).`);
  }

  if (!ok) {
    const error = isRecord(payload.error) ? payload.error : null;
    const message = typeof error?.message === 'string' ? error.message : null;
    throw new Error(message ?? `Failed to load AI config (${status}).`);
  }

  const result = savedConfig.nullable().safeParse(payload.data);
  if (payload.success !== true || !result.success) {
    throw new Error('Invalid AI config response.');
  }
  return result.data;
}
