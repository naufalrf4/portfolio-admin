import { NextRequest } from 'next/server';
import { serverErrorResponse, successResponse } from '@/lib/api/responses';
import { dispatchPendingNotifications } from '@/lib/services/notificationDispatch.service';
import { sendMessage } from '@/lib/services/telegramService';
import { sendPush } from '@/lib/services/webPushService';
import { dispatchIntegrationOutbox } from '@/lib/services/integrationDispatch';

const CRON_SECRET = process.env.CRON_SECRET;

export async function POST(req: NextRequest) {
  const authHeader = req.headers.get('authorization');
  if (!CRON_SECRET || authHeader !== `Bearer ${CRON_SECRET}`) {
    return new Response('Unauthorized', { status: 401 });
  }

  try {
    let result: Awaited<ReturnType<typeof dispatchPendingNotifications>> | undefined;
    let notificationFailed = false;
    try {
      result = await dispatchPendingNotifications({
        send: sendMessage,
        sendPush,
        sleep: async (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds)),
      });
    } catch {
      notificationFailed = true;
    }
    const integrations = await dispatchIntegrationOutbox();
    if (notificationFailed) {
      return serverErrorResponse('Notification dispatch failed; integration outbox still ran');
    }
    return successResponse({
      success: true,
      ...result!,
      integrations,
      timestamp: new Date().toISOString(),
    });
  } catch {
    return serverErrorResponse('Integration outbox dispatch failed');
  }
}

export async function GET(req: NextRequest) {
  return POST(req);
}
