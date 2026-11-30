import { NextRequest, NextResponse } from 'next/server';
import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import CV from '@/models/CV';
import { requireRole } from '@/lib/auth';
import {
  buildContactClickDedupeKey,
  logTalentContactEventOnce,
} from '@/lib/talentSearchAnalytics';

/**
 * POST /api/candidates-list/[id]/contact-click
 * Logs mailto/tel initiation (not delivery). Short-window atomic dedupe.
 * Auth via cookies (sendBeacon) or Authorization header (fetch keepalive).
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    const user = await requireRole(request, ['recruiter', 'admin']);
    await connectDB();

    const { id } = await params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return NextResponse.json({ error: 'Invalid profile id' }, { status: 400 });
    }

    const body = await request.json().catch(() => null);
    const channel =
      body && typeof body === 'object'
        ? (body as { channel?: unknown }).channel
        : null;

    if (channel !== 'email' && channel !== 'phone') {
      return NextResponse.json(
        { error: 'channel must be "email" or "phone"' },
        { status: 400 }
      );
    }

    const cv = await CV.findOne({ _id: id }).select('_id').lean();
    if (!cv) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    const cvId = String((cv as { _id: unknown })._id);
    const event =
      channel === 'email' ? 'contact_email_clicked' : 'contact_phone_clicked';
    const dedupeKey = buildContactClickDedupeKey(event, user.userId, cvId);

    void logTalentContactEventOnce({
      event,
      recruiterId: user.userId,
      role: user.role || 'recruiter',
      candidateId: cvId,
      dedupeKey,
    });

    return new NextResponse(null, { status: 204 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (message === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: 'PASSWORD_RESET_REQUIRED' }, { status: 403 });
    }
    if (message === 'Forbidden' || message === 'COMPANY_PROFILE_INCOMPLETE') {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    console.error('[candidates-list/contact-click]', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
