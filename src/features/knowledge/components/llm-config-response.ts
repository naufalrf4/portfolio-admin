function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

export function readLlmConfigResponse<T>(
  ok: boolean,
  status: number,
  payload: unknown,
): T | null {
  if (!isRecord(payload)) {
    throw new Error(`Invalid AI config response (${status}).`);
  }

  if (!ok) {
    const error = isRecord(payload.error) ? payload.error : null;
    const message = typeof error?.message === 'string' ? error.message : null;
    throw new Error(message ?? `Failed to load AI config (${status}).`);
  }

  if (!('data' in payload)) {
    throw new Error('Invalid AI config response.');
  }

  if (payload.data === null) {
    return null;
  }

  if (!isRecord(payload.data)) {
    throw new Error('Invalid AI config response.');
  }

  return payload.data as T;
}
