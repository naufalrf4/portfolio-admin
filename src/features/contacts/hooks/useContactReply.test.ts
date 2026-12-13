import { afterEach, describe, expect, test } from 'bun:test';
import { createContactReplySender } from './useContactReply';

const originalFetch = globalThis.fetch;

afterEach(() => {
  globalThis.fetch = originalFetch;
});

function captureRequests(respond: (request: Request) => Promise<Response>) {
  const requests: Request[] = [];
  globalThis.fetch = Object.assign(async (input: RequestInfo | URL, init?: RequestInit) => {
    const request = new Request(new URL(String(input), 'https://admin.example.test'), init);
    requests.push(request);
    return respond(request);
  }, { preconnect: originalFetch.preconnect });
  return requests;
}

describe('contact reply requests', () => {
  test('reuses one outbox key after a lost response and rotates it after acknowledgement', async () => {
    const send = createContactReplySender();
    const queued = new Set<string>();
    const requests = captureRequests(async (request) => {
      const key = request.headers.get('Idempotency-Key');
      if (!key) return Response.json({ success: false }, { status: 400 });
      queued.add(key);
      if (requests.length === 1) throw new Error('response lost after commit');
      return Response.json({ success: true });
    });

    await expect(send('a', 'Re: Test', 'Hello')).rejects.toThrow('response lost');
    expect(await send('a', 'Re: Test', 'Hello')).toBe(true);
    expect(queued.size).toBe(1);
    expect(requests[0]!.method).toBe('PATCH');
    expect(requests[0]!.url).toBe('https://admin.example.test/api/v1/admin/contacts/a');
    expect(requests[0]!.headers.get('Content-Type')).toBe('application/json');
    expect(await requests[0]!.json()).toEqual({ replied: true, replySubject: 'Re: Test', replyMessage: 'Hello' });
    expect(await send('a', 'Re: Test', 'Hello')).toBe(true);
    expect(queued.size).toBe(2);
  });

  test('keeps an unsuccessful draft retryable and separates edits and recipients', async () => {
    const send = createContactReplySender();
    const requests = captureRequests(async () =>
      Response.json({ success: false, error: { message: 'busy' } }, { status: 503 })
    );
    await expect(send('a', 'Subject', 'Body')).rejects.toThrow('busy');
    await expect(send('a', 'Subject', 'Body')).rejects.toThrow('busy');
    await expect(send('a', 'Edited', 'Body')).rejects.toThrow('busy');
    await expect(send('a', 'Edited', 'New')).rejects.toThrow('busy');
    await expect(send('b', 'Edited', 'New')).rejects.toThrow('busy');
    await expect(send('a', 'Edited', 'New')).rejects.toThrow('busy');
    const keys = requests.map((request) => request.headers.get('Idempotency-Key'));
    expect(keys[0]).toBe(keys[1]);
    expect(keys[3]).toBe(keys[5]);
    expect(new Set(keys).size).toBe(4);
  });

  test('overlapping attempts share a key and a stale response cannot clear a newer draft', async () => {
    const send = createContactReplySender();
    let release!: (response: Response) => void;
    const firstResponse = new Promise<Response>((resolve) => { release = resolve; });
    const requests = captureRequests(async () => requests.length === 1
      ? firstResponse
      : Response.json({ success: false, error: { message: 'retry' } }));
    const first = send('a', 'Subject', 'Body');
    await expect(send('a', 'Subject', 'Body')).rejects.toThrow('retry');
    await expect(send('a', 'Subject', 'Changed')).rejects.toThrow('retry');
    release(Response.json({ success: true }));
    expect(await first).toBe(true);
    await expect(send('a', 'Subject', 'Changed')).rejects.toThrow('retry');
    const keys = requests.map((request) => request.headers.get('Idempotency-Key'));
    expect(keys[0]).toBe(keys[1]);
    expect(keys[2]).not.toBe(keys[1]);
    expect(keys[2]).toBe(keys[3]);
  });

  test('a lost overlapping response keeps the acknowledged key for its retry', async () => {
    const send = createContactReplySender();
    let lose!: (reason: Error) => void;
    const delayed = new Promise<Response>((_, reject) => { lose = reject; });
    const requests = captureRequests(async () => requests.length === 2
      ? delayed
      : Response.json({ success: true }));
    const first = send('a', 'Subject', 'Body');
    const overlapping = send('a', 'Subject', 'Body');
    expect(await first).toBe(true);
    lose(new Error('response lost'));
    await expect(overlapping).rejects.toThrow('response lost');
    expect(await send('a', 'Subject', 'Body')).toBe(true);
    expect(new Set(requests.map((request) => request.headers.get('Idempotency-Key'))).size).toBe(1);
    expect(await send('a', 'Subject', 'Body')).toBe(true);
    expect(requests[3]!.headers.get('Idempotency-Key')).not.toBe(requests[0]!.headers.get('Idempotency-Key'));
  });

  test('empty subject or body cannot accidentally mark a contact replied', async () => {
    const requests = captureRequests(async () => Response.json({ success: true }));
    const send = createContactReplySender();
    expect(await send('a', ' ', 'Hello')).toBe(false);
    expect(await send('a', 'Subject', ' ')).toBe(false);
    expect(requests).toHaveLength(0);
  });
});
