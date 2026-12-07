/**
 * @jest-environment node
 */
import { POST } from '@/app/api/webhooks/resend/route';
import { NextRequest } from 'next/server';

jest.mock('svix', () => ({
  Webhook: jest.fn().mockImplementation(() => ({
    verify: jest.fn(),
  })),
}));

jest.mock('@/lib/email/processResendWebhook', () => ({
  processResendWebhookEvent: jest.fn(),
}));

import { Webhook } from 'svix';
import { processResendWebhookEvent } from '@/lib/email/processResendWebhook';

describe('POST /api/webhooks/resend', () => {
  const originalSecret = process.env.RESEND_WEBHOOK_SECRET;

  beforeEach(() => {
    jest.clearAllMocks();
    process.env.RESEND_WEBHOOK_SECRET = 'whsec_test';
  });

  afterAll(() => {
    process.env.RESEND_WEBHOOK_SECRET = originalSecret;
  });

  function buildRequest(body: string): NextRequest {
    return new NextRequest('http://localhost/api/webhooks/resend', {
      method: 'POST',
      body,
      headers: {
        'svix-id': 'msg_1',
        'svix-timestamp': '123',
        'svix-signature': 'v1,sig',
        'content-type': 'application/json',
      },
    });
  }

  it('rejects invalid signatures without processing', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => {
        throw new Error('bad sig');
      },
    }));

    const res = await POST(buildRequest('{}'));
    expect(res.status).toBe(400);
    expect(processResendWebhookEvent).not.toHaveBeenCalled();
  });

  it('returns 200 when processed successfully', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockResolvedValue({
      received: true,
      status: 'processed',
      outcome: 'campaign_updated',
      scope: 'campaign',
    });

    const body = JSON.stringify({
      type: 'email.delivered',
      data: { email_id: 're_123', to: ['a@example.com'] },
    });
    const res = await POST(buildRequest(body));
    const json = await res.json();

    expect(res.status).toBe(200);
    expect(processResendWebhookEvent).toHaveBeenCalledWith({
      svixId: 'msg_1',
      event: {
        type: 'email.delivered',
        data: { email_id: 're_123', to: ['a@example.com'] },
      },
    });
    expect(json.outcome).toBe('campaign_updated');
  });

  it('returns 200 for already_processed duplicates', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockResolvedValue({
      received: true,
      status: 'already_processed',
      outcome: 'campaign_updated',
      scope: 'campaign',
      duplicate: true,
    });

    const res = await POST(
      buildRequest(JSON.stringify({ type: 'email.delivered', data: { email_id: 'x' } })),
    );
    expect(res.status).toBe(200);
  });

  it('returns 200 for quarantined payload mismatch (no retry encouragement)', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockResolvedValue({
      received: true,
      status: 'quarantined',
      outcome: 'payload_mismatch',
      scope: 'ignored',
      retryable: false,
    });

    const res = await POST(
      buildRequest(JSON.stringify({ type: 'email.bounced', data: { email_id: 'x' } })),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.status).toBe('quarantined');
  });

  it('returns 503 Retry-After when claim is busy', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockResolvedValue({
      received: true,
      status: 'busy',
      outcome: 'claim_held',
      scope: 'ignored',
      retryable: true,
    });

    const res = await POST(
      buildRequest(JSON.stringify({ type: 'email.delivered', data: { email_id: 'x' } })),
    );
    expect(res.status).toBe(503);
    expect(res.headers.get('Retry-After')).toBe('5');
  });

  it('returns 500 when processing reports failed (retryable)', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockResolvedValue({
      received: true,
      status: 'failed',
      outcome: 'processing_error',
      scope: 'ignored',
      retryable: true,
    });

    const res = await POST(
      buildRequest(JSON.stringify({ type: 'email.bounced', data: { email_id: 'x' } })),
    );
    expect(res.status).toBe(500);
    const json = await res.json();
    expect(json.status).toBe('failed');
  });

  it('returns 500 when processor throws', async () => {
    (Webhook as unknown as jest.Mock).mockImplementation(() => ({
      verify: () => undefined,
    }));
    (processResendWebhookEvent as jest.Mock).mockRejectedValue(new Error('boom'));

    const res = await POST(
      buildRequest(JSON.stringify({ type: 'email.bounced', data: { email_id: 'x' } })),
    );
    expect(res.status).toBe(500);
  });
});
