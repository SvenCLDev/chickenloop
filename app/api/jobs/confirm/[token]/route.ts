import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import {
  consumeJobConfirmToken,
  hashJobConfirmToken,
  peekJobConfirmToken,
  type JobConfirmTokenPeekFailure,
  type JobConfirmTokenPeekSuccess,
} from '@/lib/jobs/jobConfirmToken';
import {
  consumeCampaignDigestConfirmToken,
  peekCampaignDigestConfirmToken,
} from '@/lib/jobs/campaignDigestConfirmToken';
import { getEffectiveExpiry, JOB_VALIDITY_DAYS } from '@/lib/jobs/jobValidity';
import { revalidateJobPages } from '@/lib/revalidateJobs';
import Job from '@/models/Job';
import JobConfirmToken, {
  JOB_CONFIRM_DIGEST_PURPOSE,
} from '@/models/JobConfirmToken';
import mongoose from 'mongoose';

function isPeekFailure(
  peek: JobConfirmTokenPeekSuccess | JobConfirmTokenPeekFailure,
): peek is JobConfirmTokenPeekFailure {
  return (
    peek.status === 'not_found' ||
    peek.status === 'expired' ||
    peek.status === 'job_missing'
  );
}

async function resolveTokenPurpose(
  rawToken: string,
): Promise<'digest' | 'single' | 'missing'> {
  const tokenHash = hashJobConfirmToken(rawToken);
  const row = await JobConfirmToken.findOne({ tokenHash })
    .select('purpose')
    .lean();
  if (!row) return 'missing';
  return row.purpose === JOB_CONFIRM_DIGEST_PURPOSE ? 'digest' : 'single';
}

/**
 * GET /api/jobs/confirm/[token]
 * Validate an email confirmation token without consuming it (scanner-safe).
 * Digest tokens return the full bound job list and a single canConfirm flag.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    await connectDB();
    const { token } = await params;
    const purpose = await resolveTokenPurpose(token);

    if (purpose === 'digest' || purpose === 'missing') {
      const digest = await peekCampaignDigestConfirmToken(token);
      if (
        digest.status === 'valid' ||
        digest.status === 'used' ||
        digest.status === 'partial'
      ) {
        return NextResponse.json({
          status: digest.status,
          purpose: 'digest',
          jobs: digest.jobs.map((j) => ({
            jobId: j.jobId,
            jobTitle: j.jobTitle,
            closesAt: j.closesAt,
            validThrough: j.validThrough,
            effectiveExpiry: j.effectiveExpiry,
            published: j.published,
            canConfirm: j.canConfirm,
          })),
          // Compatibility fields for single-job UI shape (first job).
          jobTitle: digest.jobs[0]?.jobTitle ?? '',
          jobId: digest.jobs[0]?.jobId ?? '',
          closesAt: digest.jobs[0]?.closesAt ?? null,
          validThrough: digest.jobs[0]?.validThrough ?? null,
          effectiveExpiry: digest.jobs[0]?.effectiveExpiry ?? null,
          published: digest.jobs.some((j) => j.published),
          alreadyConfirmed: digest.alreadyConfirmed,
          validityDays: digest.validityDays,
          canConfirm: digest.canConfirm,
          message: digest.message,
        });
      }
      if (purpose === 'digest') {
        return NextResponse.json(
          {
            error: digest.status === 'expired' ? digest.error : 'Invalid confirmation link',
            code: digest.status === 'expired' ? digest.code : 'NOT_FOUND',
            status: digest.status,
          },
          { status: digest.status === 'expired' ? 400 : 404 },
        );
      }
    }

    const peek = await peekJobConfirmToken(token);

    if (isPeekFailure(peek)) {
      return NextResponse.json(
        { error: peek.error, code: peek.code, status: peek.status },
        { status: peek.status === 'not_found' || peek.status === 'job_missing' ? 404 : 400 },
      );
    }

    return NextResponse.json({
      status: peek.status,
      purpose: 'single',
      jobTitle: peek.jobTitle,
      jobId: peek.jobId,
      closesAt: peek.closesAt,
      validThrough: peek.validThrough,
      effectiveExpiry: peek.effectiveExpiry,
      published: peek.published,
      alreadyConfirmed: peek.alreadyConfirmed,
      validityDays: JOB_VALIDITY_DAYS,
      canConfirm: peek.status === 'valid',
      jobs: [
        {
          jobId: peek.jobId,
          jobTitle: peek.jobTitle,
          closesAt: peek.closesAt,
          validThrough: peek.validThrough,
          effectiveExpiry: peek.effectiveExpiry,
          published: peek.published,
          canConfirm: peek.status === 'valid',
        },
      ],
      message:
        peek.status === 'valid'
          ? `Confirming extends this job's validity by ${JOB_VALIDITY_DAYS} days from now. The original posting date does not change.`
          : peek.status === 'used'
            ? peek.alreadyConfirmed
              ? 'This job has already been confirmed with this link.'
              : 'This confirmation link has already been used.'
            : "This job's closing date has passed. Update the closing date in your recruiter dashboard before confirming.",
    });
  } catch (error: unknown) {
    console.error('[job confirm token GET]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}

/**
 * POST /api/jobs/confirm/[token]
 * Consume the token once.
 * Digest: one action confirms all currently eligible bound jobs (Phase 1).
 * Single: confirms the one bound job via the Phase 1 service.
 */
export async function POST(
  _request: NextRequest,
  { params }: { params: Promise<{ token: string }> },
) {
  try {
    await connectDB();
    const { token } = await params;
    const purpose = await resolveTokenPurpose(token);

    if (purpose === 'digest') {
      const result = await consumeCampaignDigestConfirmToken(token);
      if (!result.ok) {
        return NextResponse.json(
          { error: result.error, code: result.code },
          { status: result.status },
        );
      }

      for (const jobId of result.confirmedJobIds) {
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
      }

      return NextResponse.json({
        success: true,
        purpose: 'digest',
        alreadyConfirmed: result.alreadyConfirmed === true,
        validityDays: result.validityDays,
        confirmedJobIds: result.confirmedJobIds,
        skipped: result.skipped,
        message: result.alreadyConfirmed
          ? 'These jobs were already confirmed.'
          : `Confirmed ${result.confirmedJobIds.length} job(s). Validity extended by ${result.validityDays} days.`,
      });
    }

    const result = await consumeJobConfirmToken(token);

    if (!result.ok) {
      return NextResponse.json(
        { error: result.error, code: result.code },
        { status: result.status },
      );
    }

    if (mongoose.Types.ObjectId.isValid(result.job._id)) {
      const lean = await Job.findById(result.job._id).select('title country').lean();
      if (lean) {
        revalidateJobPages({
          _id: result.job._id,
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
      purpose: 'single',
      alreadyConfirmed: result.alreadyConfirmed === true,
      validityDays: JOB_VALIDITY_DAYS,
      confirmedJobIds: [result.job._id],
      job: {
        ...result.job,
        effectiveExpiry,
      },
      message: result.alreadyConfirmed
        ? 'This job was already confirmed.'
        : `Job confirmed. Validity extended by ${JOB_VALIDITY_DAYS} days.`,
    });
  } catch (error: unknown) {
    console.error('[job confirm token POST]', error instanceof Error ? error.message : error);
    return NextResponse.json({ error: 'Internal server error' }, { status: 500 });
  }
}
