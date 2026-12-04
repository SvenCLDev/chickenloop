import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import Company from '@/models/Company';
import mongoose from 'mongoose';
import { CachePresets } from '@/lib/cache';
import { getHomepageLatestJobs } from '@/lib/homepageJobs';
import { andWithEnforcedPubliclyActiveJobFilter } from '@/lib/jobs/jobValidity';

// GET - Get all jobs (accessible to all users, including anonymous)
// This endpoint is kept for backward compatibility - it uses the same logic as /api/jobs
export async function GET(request: NextRequest) {
  try {
    const { searchParams } = new URL(request.url);
    const limitParam = searchParams.get('limit');

    // Lightweight homepage slice: newest jobs only, minimal JobCard fields
    if (limitParam !== null) {
      const limit = Math.min(Math.max(1, Number(limitParam) || 6), 20);
      const jobs = await getHomepageLatestJobs(limit);
      const cacheHeaders = CachePresets.short();
      return NextResponse.json({ jobs }, { status: 200, headers: cacheHeaders });
    }

    console.log('[API /jobs-list] Starting request (forwarding to /api/jobs logic)');

    // Add timeout for database connection
    const startTime = Date.now();
    const dbPromise = connectDB();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Database connection timeout after 15 seconds')), 15000)
    );

    await Promise.race([dbPromise, timeoutPromise]);
    const connectTime = Date.now() - startTime;
    console.log(`[API /jobs-list] Database connected in ${connectTime}ms`);

    const readyState = mongoose.connection.readyState;
    if (readyState !== 1) {
      throw new Error(`Database connection not ready. State: ${readyState}`);
    }

    const dbConnection = mongoose.connection.db;
    if (!dbConnection) {
      throw new Error('Database object not available after connection');
    }

    // Get query parameters
    const featured = searchParams.get('featured');
    const now = new Date();

    const collection = dbConnection.collection('jobs');
    const queryFilter: Record<string, unknown> = {};

    // If featured=true, filter for currently featured jobs (now <= featuredUntil)
    if (featured === 'true') {
      queryFilter.featuredUntil = { $gte: now };
    }

    // Phase 3B.1: when JOB_EXPIRY_ENFORCE is on, apply publicly-active filter in Mongo.
    // When off, preserve prior behaviour (no published predicate here; JS filter below).
    const finalQueryFilter = andWithEnforcedPubliclyActiveJobFilter(queryFilter, now);

    // Use index hint for better performance
    // Project only the fields needed for list display (include pictures for thumbnails)
    const projection = {
      _id: 1,
      title: 1,
      company: 1,
      city: 1, // Updated from location to city
      country: 1,
      salary: 1,
      type: 1,
      recruiter: 1,
      companyId: 1,
      sports: 1,
      occupationalAreas: 1,
      published: 1,
      featured: 1,
      featuredUntil: 1,
      pictures: 1, // Need for list thumbnails
      createdAt: 1,
      updatedAt: 1,
      lastRecruiterEditAt: 1,
      // Exclude: description, languages, qualifications (loaded on detail page)
    };

    let queryCursor = collection.find(finalQueryFilter)
      .project(projection)
      .maxTimeMS(10000);
    // Hint only when the query still looks like the historical published+createdAt path.
    // Enforced eligibility uses a different shape; avoid forcing a mismatched hint.
    if (!('$and' in finalQueryFilter)) {
      queryCursor = queryCursor.hint({ published: 1, createdAt: -1 });
    }
    let jobsWithoutPopulate: any[] = await queryCursor.toArray();

    // Filter for published jobs (legacy post-filter; eligibility is enforced in Mongo when flag on)
    jobsWithoutPopulate = jobsWithoutPopulate.filter((job: any) => job.published !== false);

    // Convert ObjectIds to strings
    jobsWithoutPopulate = jobsWithoutPopulate.map((job: any) => ({
      ...job,
      _id: job._id.toString(),
      recruiter: job.recruiter ? job.recruiter.toString() : null,
      companyId: job.companyId ? job.companyId.toString() : null,
    }));

    // Sort by last recruiter edit (listing order); fallback to createdAt
    jobsWithoutPopulate.sort((a: any, b: any) => {
      const dateA = new Date(a.lastRecruiterEditAt || a.createdAt || 0).getTime();
      const dateB = new Date(b.lastRecruiterEditAt || b.createdAt || 0).getTime();
      return dateB - dateA;
    });

    // Populate recruiter info
    let jobs = jobsWithoutPopulate;
    if (jobsWithoutPopulate.length > 0 && jobsWithoutPopulate[0].recruiter) {
      try {
        const db = mongoose.connection.db;
        if (db) {
          const usersCollection = db.collection('users');
          const recruiterIds = [...new Set(jobsWithoutPopulate.map((j: any) => j.recruiter).filter(Boolean))];

          const recruiters = await usersCollection.find({
            _id: { $in: recruiterIds.map((id: string) => new mongoose.Types.ObjectId(id)) }
          })
            .project({ name: 1, email: 1 })
            .maxTimeMS(3000)
            .toArray();

          const recruiterMap = new Map(
            recruiters.map((r: any) => [r._id.toString(), { name: r.name, email: r.email }])
          );

          jobs = jobsWithoutPopulate.map((job: any) => ({
            ...job,
            recruiter: job.recruiter ? (recruiterMap.get(job.recruiter) || { _id: job.recruiter }) : null
          }));
        }
      } catch (populateError: any) {
        console.error('[API /jobs-list] Populate error:', populateError.message);
        jobs = jobsWithoutPopulate;
      }
    }

    // Populate company name, pictures, and logo from Company collection (for job cards)
    if (jobs.length > 0) {
      try {
        const db = mongoose.connection.db;
        if (db) {
          const companiesCollection = db.collection(Company.collection.name);
          const companyIds = [...new Set(jobs.map((j: any) => j.companyId).filter(Boolean))];
          const companies = await companiesCollection.find({
            _id: { $in: companyIds.map((id: string) => new mongoose.Types.ObjectId(id)) }
          })
            .project({ name: 1, pictures: 1, logo: 1 })
            .maxTimeMS(3000)
            .toArray();
          const companyMap = new Map(
            companies.map((c: any) => [c._id.toString(), {
              name: c.name || '',
              pictures: Array.isArray(c.pictures) ? c.pictures : [],
              logo: c.logo || null,
            }])
          );
          jobs = jobs.map((job: any) => {
            const company = job.companyId ? companyMap.get(job.companyId) : null;
            let pictures = job.pictures && Array.isArray(job.pictures) && job.pictures.length > 0
              ? job.pictures
              : [];
            // Fallback: if job has no picture, use company's first picture or logo
            if (pictures.length === 0 && company) {
              const fallback = (company.pictures?.length > 0 ? company.pictures[0] : null) || company.logo;
              if (fallback) pictures = [fallback];
            }
            return {
              ...job,
              company: job.company || (company?.name ?? ''),
              pictures,
            };
          });
        }
      } catch (companyError: any) {
        console.error('[API /jobs-list] Company populate error:', companyError.message);
      }
    }

    // Runtime source of truth for featured display: now <= featuredUntil
    jobs = jobs.map((job: any) => {
      const until = job.featuredUntil ? new Date(job.featuredUntil) : null;
      const isFeatured = !!(until && !Number.isNaN(until.getTime()) && until.getTime() >= Date.now());
      return {
        ...job,
        featured: isFeatured,
      };
    });

    // Add cache headers - jobs can be cached for 2 minutes with stale-while-revalidate
    const cacheHeaders = CachePresets.short();

    return NextResponse.json({ jobs }, {
      status: 200,
      headers: cacheHeaders,
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error in /api/jobs-list:', error);
    return NextResponse.json(
      { error: errorMessage || 'Internal server error' },
      { status: 500 }
    );
  }
}

