import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { assertAdminSameOrigin } from '@/lib/adminSameOrigin';
import {
  CAMPAIGN_RESUME_CONFIRMATION,
  CAMPAIGN_STOP_NOTE_MAX_LENGTH,
  clearCampaignEmergencyStop,
} from '@/lib/email/campaignSendControls';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * POST — Explicit resume (clears DB latch only).
 * Body: `{ note: string, confirm: 'RESUME_CAMPAIGN_SENDS' }` only.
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

    const allowedKeys = new Set(['note', 'confirm']);
    for (const key of Object.keys(body)) {
      if (!allowedKeys.has(key)) {
        return NextResponse.json(
          { error: `Unexpected field: ${key}` },
          { status: 400 },
        );
      }
    }

    if (typeof body.confirm !== 'string' || body.confirm !== CAMPAIGN_RESUME_CONFIRMATION) {
      return NextResponse.json(
        { error: `confirm must be exactly ${CAMPAIGN_RESUME_CONFIRMATION}` },
        { status: 400 },
      );
    }

    if (typeof body.note !== 'string' || body.note.trim().length === 0) {
      return NextResponse.json(
        { error: 'note is required and must be a non-empty string' },
        { status: 400 },
      );
    }

    const note = body.note.trim();
    if (note.length > CAMPAIGN_STOP_NOTE_MAX_LENGTH) {
      return NextResponse.json(
        { error: `note exceeds ${CAMPAIGN_STOP_NOTE_MAX_LENGTH} characters` },
        { status: 400 },
      );
    }

    const result = await clearCampaignEmergencyStop({
      actor: { userId: admin.userId, email: admin.email },
      note,
    });

    if (!result.ok) {
      return NextResponse.json(
        { error: 'Campaign emergency stop could not be cleared', state: result.state },
        { status: 409 },
      );
    }

    return NextResponse.json({
      success: true,
      alreadyCleared: result.alreadyCleared,
      state: result.state,
      warning: result.state.resumeBlockedByEnv
        ? 'DB latch cleared but CAMPAIGN_SENDS_STOPPED env still blocks campaign sends'
        : undefined,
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
    console.error('[API POST /admin/campaign-send-control/resume]', message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}