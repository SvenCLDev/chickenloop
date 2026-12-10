import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { assertAdminSameOrigin } from '@/lib/adminSameOrigin';
import {
  activateCampaignEmergencyStop,
  CAMPAIGN_STOP_NOTE_MAX_LENGTH,
} from '@/lib/email/campaignSendControls';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * POST — Activate the DB emergency-stop latch (idempotent).
 * Body: `{ note?: string }` only.
 */
export async function POST(request: NextRequest) {
  try {
    const admin = await requireRole(request, ['admin']);
    assertAdminSameOrigin(request);

    let body: unknown;
    try {
      body = await request.json();
    } catch {
      return NextResponse.json({ error: 'Invalid JSON body' }, { status: 400 });
    }

    if (!isPlainObject(body)) {
      return NextResponse.json({ error: 'Body must be a JSON object' }, { status: 400 });
    }

    const allowedKeys = new Set(['note']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return NextResponse.json(
          { error: `Unexpected field: ${key}` },
          { status: 400 },
        );
      }
    }

    let note: string | null = null;
    if (body.note !== undefined && body.note !== null) {
      if (typeof body.note !== 'string') {
        return NextResponse.json({ error: 'note must be a string' }, { status: 400 });
      }
      const trimmed = body.note.trim();
      if (trimmed.length > CAMPAIGN_STOP_NOTE_MAX_LENGTH) {
        return NextResponse.json(
          { error: `note exceeds ${CAMPAIGN_STOP_NOTE_MAX_LENGTH} characters` },
          { status: 400 },
        );
      }
      note = trimmed.length > 0 ? trimmed : null;
    }

    const result = await activateCampaignEmergencyStop({
      actor: { userId: admin.userId, email: admin.email },
      note,
    });

    return NextResponse.json({
      success: true,
      alreadyStopped: result.alreadyStopped,
      state: result.state,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (message === 'Forbidden' || message === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    if (message === 'INVALID_ORIGIN') {
      return NextResponse.json({ error: 'Invalid origin' }, { status: 403 });
    }
    console.error('[API POST /admin/campaign-send-control/stop]', message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
