import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import { requireRole } from '@/lib/auth';
import { confirmJobOwnedByRecruiter } from '@/lib/jobs/confirmJob';
import { getEffectiveExpiry } from '@/lib/jobs/jobValidity';
import { revalidateJobPages } from '@/lib/revalidateJobs';
import Job from '@/models/Job';
import mongoose from 'mongoose';

/**
 * POST /api/recruiter/jobs/[jobId]/confirm
 * Explicit recruiter confirmation: extends validThrough by 90 days from now,
 * preserves datePosted, can reactivate expired/unpublished jobs when closesAt
 * is missing or still in the future.
 */
export async function POST(
  request: NextRequest,
  { params }: { params: Promise<{ jobId: string }> }
) {
  try {
    const user = await requireRole(request, ['recruiter']);
    await connectDB();

    const { jobId } = await params;
    const result = await confirmJobOwnedByRecruiter({
      jobId,
      recruiterId: user.userId,
    });

    if (!result.ok) {
      return NextResponse.json(
        {
          error: result.error,
          ...(result.code ? { code: result.code } : {}),
        },
        { status: result.status },
      );
    }

    // Revalidate public pages using title/country from DB
    if (mongoose.Types.ObjectId.isValid(jobId)) {
      const lean = await Job.findById(jobId).select('title country').lean();
      if (lean) {
        revalidateJobPages({
          _id: jobId,
          title: lean.title,
          country: lean.country ?? null,
        });
      }
    }

    const effectiveExpiry = getEffectiveExpiry({
      validThrough: result.job.validThrough,
      closesAt: result.job.closesAt,
    });

    return NextResponse.json({
      success: true,
      job: {
        ...result.job,
        effectiveExpiry,
      },
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    if (message === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (message === 'Forbidden' || message === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: message }, { status: 403 });
    }
    if (message === 'COMPANY_PROFILE_INCOMPLETE') {
      return NextResponse.json({ error: 'COMPANY_PROFILE_INCOMPLETE' }, { status: 403 });
    }
    console.error('[confirm job]', error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
