import { NextRequest, NextResponse } from 'next/server';
import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import CV from '@/models/CV';
import { requireRole } from '@/lib/auth';
import {
  buildRevealDedupeKey,
  logTalentContactEventOnce,
} from '@/lib/talentSearchAnalytics';

/**
 * POST /api/candidates-list/[id]/reveal
 * Authenticated recruiter/admin only. Returns CV.email or CV.phone only.
 * Logs email_revealed / phone_revealed once per recruiter–CV pair (atomic).
 * Analytics failure must not fail the reveal response.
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
    const field = body && typeof body === 'object' ? (body as { field?: unknown }).field : null;

    if (field !== 'email' && field !== 'phone') {
      return NextResponse.json(
        { error: 'field must be "email" or "phone"' },
        { status: 400 }
      );
    }

    const query: Record<string, unknown> = { _id: id };
    // Recruiters may view unpublished in some admin cases; mirror detail API for recruiters/admins
    if (user.role !== 'admin' && user.role !== 'recruiter') {
      query.published = { $ne: false };
    }

    const cv = await CV.findOne(query).select('email phone published').lean();
    if (!cv) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    if (user.role === 'recruiter' && (cv as { published?: boolean }).published === false) {
      // Recruiters historically could see unpublished via detail; keep consistent with detail route
      // which only filters published for non-recruiter tiers. Allow recruiter access.
    }

    const valueRaw =
      field === 'email'
        ? (cv as { email?: string }).email
        : (cv as { phone?: string }).phone;
    const value = typeof valueRaw === 'string' ? valueRaw.trim() : '';

    if (!value) {
      return NextResponse.json(
        { error: field === 'email' ? 'Email not available' : 'Phone not available' },
        { status: 404 }
      );
    }

    const cvId = String((cv as { _id: unknown })._id);
    const event = field === 'email' ? 'email_revealed' : 'phone_revealed';
    const dedupeKey = buildRevealDedupeKey(event, user.userId, cvId);

    // Fire-and-forget analytics — never block or fail the reveal
    void logTalentContactEventOnce({
      event,
      recruiterId: user.userId,
      role: user.role || 'recruiter',
      candidateId: cvId,
      dedupeKey,
    });

    return NextResponse.json(
      {
        field,
        value,
        // Do not return the other contact field
      },
      { status: 200 }
    );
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
    console.error('[candidates-list/reveal]', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
