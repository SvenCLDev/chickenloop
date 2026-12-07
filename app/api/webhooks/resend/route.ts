import { NextRequest, NextResponse } from 'next/server';
import { Webhook } from 'svix';
import connectDB from '@/lib/db';
import {
  processResendWebhookEvent,
  type ResendWebhookPayload,
} from '@/lib/email/processResendWebhook';

export const runtime = 'nodejs';

/**
 * POST /api/webhooks/resend
 * Resend (Svix) webhook for delivery events.
 *
 * HTTP semantics (Phase 3C.4.6.2):
 * - 200: processed | already_processed | quarantined (mismatch / legacy unverified)
 * - 503: busy (another worker holds lease) or DB unavailable — provider should retry
 * - 500: processing failed / lost_claim — provider should retry
 * - 400: invalid signature or payload
 * Quarantined mismatches are ACK'd (200, retryable:false) so providers do not
 * hammer a permanently disagreeing payload; original event is unchanged.
 *
 * Svix verification runs before connectDB. Connection is established once per
 * request before processResendWebhookEvent (which also awaits connectDB as a
 * safety gate before the first event write).
 */
export async function POST(request: NextRequest) {
  const secret = process.env.RESEND_WEBHOOK_SECRET?.trim();
  if (!secret) {
    console.error('[webhooks/resend] RESEND_WEBHOOK_SECRET is not set');
    return NextResponse.json({ error: 'Webhook not configured' }, { status: 503 });
  }

  const payload = await request.text();
  const svixId = request.headers.get('svix-id');
  const svixTimestamp = request.headers.get('svix-timestamp');
  const svixSignature = request.headers.get('svix-signature');

  if (!svixId || !svixTimestamp || !svixSignature) {
    return NextResponse.json({ error: 'Missing Svix signature headers' }, { status: 400 });
  }

  try {
    const wh = new Webhook(secret);
    wh.verify(payload, {
      'svix-id': svixId,
      'svix-timestamp': svixTimestamp,
      'svix-signature': svixSignature,
    });
  } catch (err) {
    console.warn('[webhooks/resend] Invalid signature', err);
    return NextResponse.json({ error: 'Invalid signature' }, { status: 400 });
  }

  let event: ResendWebhookPayload;
  try {
    event = JSON.parse(payload) as ResendWebhookPayload;
  } catch {
    return NextResponse.json({ error: 'Invalid JSON payload' }, { status: 400 });
  }

  try {
    await connectDB();
  } catch (err) {
    console.error('[webhooks/resend] database connection failed', err);
    // Do not ACK — provider should retry. No event create/claim attempted.
    return NextResponse.json(
      { received: false, error: 'Database unavailable', retryable: true },
      { status: 503, headers: { 'Retry-After': '5' } },
    );
  }

  try {
    const result = await processResendWebhookEvent({
      svixId,
      event,
    });

    if (result.status === 'busy') {
      return NextResponse.json(result, {
        status: 503,
        headers: { 'Retry-After': '5' },
      });
    }

    if (result.status === 'failed') {
      return NextResponse.json(result, { status: 500 });
    }

    // processed | already_processed | quarantined
    return NextResponse.json(result, { status: 200 });
  } catch (err) {
    console.error('[webhooks/resend] handler threw', err);
    return NextResponse.json({ error: 'Internal error' }, { status: 500 });
  }
}
