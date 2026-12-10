import { NextRequest, NextResponse } from 'next/server';
import { requireRole } from '@/lib/auth';
import { getCampaignEmergencyStopState } from '@/lib/email/campaignSendControls';

/**
 * GET — Admin status of the legacy validity campaign emergency-stop latch.
 * Distinguishes DB stop, env stop, and effective stop. No secrets exposed.
 */
export async function GET(request: NextRequest) {
  try {
    await requireRole(request, ['admin']);
    const state = await getCampaignEmergencyStopState();
    return NextResponse.json({
      key: state.key,
      dbStopped: state.dbStopped,
      envStopped: state.envStopped,
      effectivelyStopped: state.effectivelyStopped,
      resumeBlockedByEnv: state.resumeBlockedByEnv,
      documentExists: state.documentExists,
      note: state.note,
      stoppedAt: state.stoppedAt,
      stoppedByUserId: state.stoppedByUserId,
      stoppedByEmail: state.stoppedByEmail,
      clearedAt: state.clearedAt,
      clearedByUserId: state.clearedByUserId,
      clearedByEmail: state.clearedByEmail,
      updatedAt: state.updatedAt,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (message === 'Forbidden' || message === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    console.error('[API GET /admin/campaign-send-control]', message);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
