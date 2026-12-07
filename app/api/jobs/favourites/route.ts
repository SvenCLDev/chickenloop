import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import User from '@/models/User';
import Job from '@/models/Job';
import { requireRole } from '@/lib/auth';
import mongoose from 'mongoose';
import { mapFavouriteJobForResponse } from '@/lib/jobs/favouriteJobsResponse';

// GET - Get all favourite jobs for the current user (job seekers only)
export async function GET(request: NextRequest) {
  try {
    const user = await requireRole(request, ['job-seeker']);
    await connectDB();

    const userData = await User.findById(user.userId).select('favouriteJobs');
    if (!userData) {
      return NextResponse.json({ error: 'User not found' }, { status: 404 });
    }

    // Read-only: never mutate or save favouriteJobs on GET
    const favouriteJobIds = (userData.favouriteJobs || []).map((id: unknown) =>
      typeof id === 'object' && id !== null && '_id' in (id as object)
        ? (id as { _id: unknown })._id
        : id,
    );

    const jobs = await Job.find({
      _id: { $in: favouriteJobIds },
      published: { $ne: false }, // published + soft-expired published; exclude unpublished
    })
      .populate('recruiter', 'name email')
      .populate('companyId', 'name')
      .sort({ createdAt: -1 })
      .lean();

    const now = new Date();

    // Optimize images: Select only one image per job (hero if exists, otherwise first)
    let jobsWithData: ReturnType<typeof mapFavouriteJobForResponse>[];
    if (jobs.length > 0) {
      try {
        const db = mongoose.connection.db;
        if (db) {
          const jobImageCollection = db.collection('jobimages');
          const jobIds = jobs.map((j) => j._id);

          const heroImages = await jobImageCollection
            .find({
              jobId: { $in: jobIds },
              isHero: true,
            })
            .project({ jobId: 1, imageUrl: 1 })
            .maxTimeMS(3000)
            .toArray();

          const heroImageMap = new Map<string, string>();
          heroImages.forEach((img) => {
            const jobIdStr = String(img.jobId);
            heroImageMap.set(jobIdStr, img.imageUrl as string);
          });

          jobsWithData = jobs.map((job) => {
            const jobIdStr = String(job._id);
            let selectedImage: string | null = null;

            if (heroImageMap.has(jobIdStr)) {
              selectedImage = heroImageMap.get(jobIdStr)!;
            } else if (job.pictures && Array.isArray(job.pictures) && job.pictures.length > 0) {
              selectedImage = job.pictures[0];
            }

            return mapFavouriteJobForResponse(
              job,
              selectedImage ? [selectedImage] : [],
              now,
            );
          });
        } else {
          jobsWithData = jobs.map((job) =>
            mapFavouriteJobForResponse(
              job,
              Array.isArray(job.pictures) ? job.pictures : [],
              now,
            ),
          );
        }
      } catch (imageError: unknown) {
        const message =
          imageError instanceof Error ? imageError.message : 'Unknown image error';
        console.error('[API /jobs/favourites] Image optimization error:', message);
        jobsWithData = jobs.map((job) =>
          mapFavouriteJobForResponse(
            job,
            Array.isArray(job.pictures) ? job.pictures : [],
            now,
          ),
        );
      }
    } else {
      jobsWithData = [];
    }

    return NextResponse.json({ jobs: jobsWithData }, { status: 200 });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    if (errorMessage === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (errorMessage === 'PASSWORD_RESET_REQUIRED') {
      return NextResponse.json({ error: 'PASSWORD_RESET_REQUIRED' }, { status: 403 });
    }
    if (error instanceof Error && error.message === 'COMPANY_PROFILE_INCOMPLETE') {
      return NextResponse.json(
        { error: 'COMPANY_PROFILE_INCOMPLETE' },
        { status: 403 },
      );
    }
    if (errorMessage === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }
    return NextResponse.json(
      { error: errorMessage || 'Internal server error' },
      { status: 500 },
    );
  }
}
