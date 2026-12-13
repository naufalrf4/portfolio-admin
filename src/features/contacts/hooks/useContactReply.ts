'use client';

import { useState } from 'react';
import { toast } from 'sonner';
import { apiClient, getErrorMessage } from '@/lib/utils/api';

export function createContactReplySender() {
  // A lost response can hide a committed outbox entry. Retry that draft with the same key.
  const pending = new Map<string, { subject: string; message: string; key: string; inFlight: number }>();

  return async (id: string, subject: string, message: string) => {
    if (!subject.trim() || !message.trim()) return false;
    let attempt = pending.get(id);
    if (attempt?.subject !== subject || attempt.message !== message) {
      attempt = { subject, message, key: crypto.randomUUID(), inFlight: 0 };
      pending.set(id, attempt);
    }
    // An earlier success must not clear the key while another response can still be lost.
    attempt.inFlight++;
    try {
      const result = await apiClient({
        url: `/api/v1/admin/contacts/${id}`,
        method: 'PATCH',
        headers: { 'Idempotency-Key': attempt.key },
        body: { replied: true, replySubject: subject, replyMessage: message },
      });
      if (!result.success) throw new Error(result.error?.message || 'Failed to send reply');
      if (attempt.inFlight === 1 && pending.get(id) === attempt) pending.delete(id);
      return true;
    } finally {
      attempt.inFlight--;
    }
  };
}

export function useContactReply() {
  const [send] = useState(createContactReplySender);
  return async (id: string, subject: string, message: string) => {
    try {
      return await send(id, subject, message);
    } catch (error) {
      toast.error(getErrorMessage(error, 'Failed to send reply'));
      return false;
    }
  };
}
