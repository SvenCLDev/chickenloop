import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import CareerAdvice from '@/models/CareerAdvice';
import { requireRole } from '@/lib/auth';
import mongoose from 'mongoose';
import {
  getAdminPeriodKpis,
} from '@/lib/adminKpiStats';
import {
  isAdminPeriodKey,
  type AdminPeriodKey,
} from '@/lib/adminPeriod';

// GET - Get statistics (admin only)
export async function GET(request: NextRequest) {
  try {
    await requireRole(request, ['admin']);

    const dbPromise = connectDB();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Database connection timeout after 10 seconds')), 10000)
    );
    await Promise.race([dbPromise, timeoutPromise]);

    const dbConnection = mongoose.connection.db;
    if (!dbConnection) {
      throw new Error('Database object not available');
    }

    const { searchParams } = new URL(request.url);
    const periodParam = searchParams.get('period');
    const periodKey: AdminPeriodKey =
      periodParam && isAdminPeriodKey(periodParam) ? periodParam : 'last_30d';

    const collectionName = CareerAdvice.collection.name;
    const [
      jobSeekersCount,
      recruitersCount,
      jobsCount,
      cvsCount,
      companiesCount,
      applicationsCount,
      careerAdviceCount,
      pendingCertificatesResult,
      periodKpis,
    ] = await Promise.all([
      dbConnection.collection('users').countDocuments({ role: 'job-seeker' }),
      dbConnection.collection('users').countDocuments({ role: 'recruiter' }),
      dbConnection.collection('jobs').countDocuments({}),
      dbConnection.collection('cvs').countDocuments({}),
      dbConnection.collection('companies').countDocuments({}),
      dbConnection.collection('applications').countDocuments({}),
      dbConnection.collection(collectionName).countDocuments({}),
      dbConnection.collection('cvs').aggregate([
        { $unwind: '$verifiedCertificates' },
        { $match: { 'verifiedCertificates.verificationStatus': 'pending_review' } },
        { $count: 'count' },
      ]).toArray(),
      getAdminPeriodKpis(periodKey),
    ]);

    const pendingCertificates = pendingCertificatesResult[0]?.count ?? 0;

    return NextResponse.json({
      statistics: {
        jobSeekers: jobSeekersCount,
        recruiters: recruitersCount,
        jobs: jobsCount,
        cvs: cvsCount,
        companies: companiesCount,
        applications: applicationsCount,
        careerAdvice: careerAdviceCount,
        pendingCertificates,
      },
      periodKpis,
    }, { status: 200 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('[API /admin/statistics] Error:', error);
    if (errorMessage === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (errorMessage === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: 'PASSWORD_RESET_REQUIRED' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'COMPANY_PROFILE_INCOMPLETE') {
      return NextResponse.json(
        { error: 'COMPANY_PROFILE_INCOMPLETE' },
        { status: 403 }
      );
    }
    if (errorMessage === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return NextResponse.json(
      { error: errorMessage || 'Internal server error' },
      { status: 500 }
    );
  }
}
