import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import Job, { EXPERIENCE_LEVELS } from '@/models/Job';
import JobImage from '@/models/JobImage';
import Company from '@/models/Company';
import User from '@/models/User';
import { requireAuth, requireRole } from '@/lib/auth';
import mongoose from 'mongoose';
import { CachePresets } from '@/lib/cache';
import { parseJobSearchParams } from '@/lib/jobSearchParams';
import { getCountryCodeFromName } from '@/lib/countryUtils';
import { isValidJobCategory } from '@/lib/jobCategories';
import { normalizeUrl } from '@/lib/normalizeUrl';
import { normalizeEmploymentType } from '@/lib/normalizeEmploymentType';
import { sanitizeJobDescription } from '@/lib/sanitizeJobDescription';
import { geocodeJobLocation } from '@/lib/geocodeJobLocation';
import { postJobToFacebook } from '@/lib/social/facebook';
import { getJobs as getPaginatedJobs } from '@/lib/jobs';
import { sendAdminPostedJobEmail } from '@/lib/email/sendAdminPostedJobEmail';
import {
  buildJobPostedConfirmationUrls,
  sendJobPostedConfirmation,
} from '@/lib/email/sendJobPostedConfirmation';
import { revalidateJobPages } from '@/lib/revalidateJobs';
import { computeTalentMatchEmailDueAt } from '@/lib/talentMatchEmailSchedule';
import {
  andWithEnforcedPubliclyActiveJobFilter,
  calculateValidityEnd,
  parseOptionalDate,
} from '@/lib/jobs/jobValidity';

/**
 * Drop one top-level listing filter key for facet aggregations.
 * Handles both flat queries and Phase 3B.1 enforced shape
 * `{ $and: [eligibility, originalQuery] }`.
 */
function omitListingFilterKey(
  filter: Record<string, unknown>,
  key: string,
): Record<string, unknown> {
  const andClauses = filter.$and;
  if (Array.isArray(andClauses) && andClauses.length >= 2) {
    const last = andClauses[andClauses.length - 1];
    if (last && typeof last === 'object' && !Array.isArray(last) && key in last) {
      const rest = { ...(last as Record<string, unknown>) };
      delete rest[key];
      return {
        $and: [...andClauses.slice(0, -1), rest],
      };
    }
  }
  const clone = { ...filter };
  delete clone[key];
  return clone;
}

// GET - Get all jobs (accessible to all users, including anonymous)
export async function GET(request: NextRequest) {
  try {
    console.log('[API /jobs] Starting request');
    console.log('[API /jobs] MONGODB_URI exists:', !!process.env.MONGODB_URI);

    // Add timeout for database connection
    const startTime = Date.now();
    const dbPromise = connectDB();
    const timeoutPromise = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Database connection timeout after 15 seconds')), 15000)
    );

    console.log('[API /jobs] Attempting database connection...');
    await Promise.race([dbPromise, timeoutPromise]);
    const connectTime = Date.now() - startTime;
    console.log(`[API /jobs] Database connected in ${connectTime}ms`);

    // Verify connection is actually ready
    const readyState = mongoose.connection.readyState;
    console.log(`[API /jobs] Connection readyState: ${readyState} (0=disconnected, 1=connected, 2=connecting, 3=disconnecting)`);

    if (readyState !== 1) {
      throw new Error(`Database connection not ready. State: ${readyState}`);
    }

    // Verify db object exists
    const dbConnection = mongoose.connection.db;
    if (!dbConnection) {
      throw new Error('Database object not available after connection');
    }
    console.log(`[API /jobs] Database object available: ${!!dbConnection}, name: ${dbConnection.databaseName}`);

    // Get query parameters
    const { searchParams } = new URL(request.url);
    const featured = searchParams.get('featured');
    const pageParam = searchParams.get('page');
    const limitParam = searchParams.get('limit');
    const hasPaginationParams = pageParam !== null || limitParam !== null;
    const now = new Date();

    // Fast path for paginated list endpoints used by /jobs infinite scroll.
    // Keep legacy behavior unchanged when pagination is not requested.
    if (hasPaginationParams) {
      const page = Math.max(1, Number(pageParam || '1') || 1);
      const limit = Math.min(50, Math.max(1, Number(limitParam || '20') || 20));
      const {
        jobs,
        hasMore,
        totalCount,
        availableCountries,
        availableCities,
        availableCategories,
        availableEmploymentTypes,
        availableActivities,
        availableLanguages,
      } = await getPaginatedJobs({
        page,
        limit,
        filters: {
          keyword: searchParams.get('keyword') || undefined,
          location: searchParams.get('location') || undefined,
          country: searchParams.get('country') || undefined,
          city: searchParams.get('city') || undefined,
          category: searchParams.get('category') || undefined,
          employmentType: searchParams.get('employmentType') || undefined,
          activity: searchParams.get('activity') || searchParams.get('sport') || undefined,
          language: searchParams.get('language') || undefined,
        },
      });
      const cacheHeaders = CachePresets.short();
      return NextResponse.json(
        {
          jobs,
          page,
          limit,
          hasMore,
          totalCount,
          availableCountries,
          availableCities,
          availableCategories,
          availableEmploymentTypes,
          availableActivities,
          availableLanguages,
        },
        {
          status: 200,
          headers: cacheHeaders,
        }
      );
    }
    
    // Parse canonical job search parameters
    const filters = parseJobSearchParams(searchParams);
    // Also support legacy 'sport' parameter for backward compatibility
    const activityValue = filters.activity || searchParams.get('sport') || null;

    console.log('[API /jobs] Querying jobs with filters:', {
      keyword: filters.keyword || null,
      location: filters.location || null,
      country: filters.country || null,
      category: filters.category || null,
      activity: activityValue || null,
      language: filters.language || null,
      city: filters.city || null,
      employmentType: filters.employmentType || null,
      featured: featured || null,
    });

    const queryStart = Date.now();
    const fetchStart = Date.now();

    // Use the dbConnection we verified above
    if (!dbConnection) {
      throw new Error('Database connection not available');
    }

    const collection = dbConnection.collection('jobs');

    // Build MongoDB query filter
    const queryFilter: any = {};

    // Always filter for published jobs (exclude only where published is explicitly false).
    // When JOB_EXPIRY_ENFORCE is on, andWithEnforcedPubliclyActiveJobFilter replaces this
    // with published:true + validity clauses (applied after other filters are built).
    queryFilter.published = { $ne: false };

    // Featured filter: a job is featured only while now <= featuredUntil
    if (featured === 'true') {
      queryFilter.featuredUntil = { $gte: now };
    }

    // Keyword filter: free-text search in title, description, or company
    if (filters.keyword) {
      const keywordRegex = new RegExp(filters.keyword.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
      queryFilter.$or = [
        { title: keywordRegex },
        { description: keywordRegex },
        { company: keywordRegex },
      ];
    }

    // Location filter: semantic search against city and country fields (OR logic)
    // This is the top search bar - searches both city and country fields semantically
    // Can be used together with city filter: when both are present, location search only checks country field
    if (filters.location) {
      // Safety guards: trim whitespace and validate minimum length
      const trimmedLocation = filters.location.trim();
      
      // Ignore input shorter than 2 characters to avoid expensive unindexed scans
      // Also limit maximum length to prevent regex DoS attacks
      if (trimmedLocation.length < 2 || trimmedLocation.length > 100) {
        // Skip location filter if too short or too long
        // This prevents expensive regex scans on unindexed fields
      } else {
        // Safely escape regex special characters to prevent regex injection
        const escapedLocation = trimmedLocation.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const locationRegex = new RegExp(escapedLocation, 'i');
        
        // Build location OR conditions: always search both city and country fields
        // Both fields are indexed, so these queries will use indexes efficiently
        const locationOr: any[] = [
          { city: locationRegex }, // Search in city name (semantic/partial match) - uses city index
          { country: locationRegex }    // Search in country code (partial match) - uses country index
        ];
        
        // Also try to convert location search term to country code and search for that
        // This handles cases where user searches "Spain" but DB has "ES"
        const countryCode = getCountryCodeFromName(trimmedLocation);
        if (countryCode) {
          // Add exact match for country code (case-insensitive)
          // Country code is already safe (2 letters), but escape for consistency
          const escapedCode = countryCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const countryCodeRegex = new RegExp(`^${escapedCode}$`, 'i');
          locationOr.push({ country: countryCodeRegex });
        }
        
        // If keyword filter already exists, we need to use $and to combine both conditions
        if (queryFilter.$or && filters.keyword) {
          // Both keyword and location filters exist - combine with $and
          // Result: (keyword matches) AND (location OR country matches)
          const keywordOr = queryFilter.$or;
          delete queryFilter.$or;
          queryFilter.$and = [
            { $or: keywordOr },
            { $or: locationOr }
          ];
        } else {
          // Only location filter (or location + other non-$or filters) - use $or directly
          queryFilter.$or = locationOr;
        }
      }
    }

    // City filter: exact match (case-insensitive) on city field ONLY
    // This is the sidebar filter - provides precise city filtering
    // When combined with location search: (location = exact city) AND (country matches location search)
    // When used alone: (location = exact city)
    if (filters.city) {
      // Safety guards: trim whitespace and validate minimum length
      const trimmedCity = filters.city.trim();
      
      // Ignore input shorter than 2 characters to avoid expensive unindexed scans
      // Also limit maximum length to prevent regex DoS attacks
      if (trimmedCity.length < 2 || trimmedCity.length > 100) {
        // Skip city filter if too short or too long
        // This prevents expensive regex scans
      } else {
        // Safely escape regex special characters to prevent regex injection
        // Use case-insensitive exact match for city field
        const cityRegex = new RegExp(`^${trimmedCity.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, 'i');
      
      // If location search is also present, combine with AND logic
      // Result: (city matches exactly) AND (country matches location search)
      if (filters.location) {
        // Location search is present - rebuild it to only check country field (not city)
        // Since city filter already constrains city, location search should only match country
        const escapedLocation = filters.location.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const locationRegex = new RegExp(escapedLocation, 'i');
        
        // Build country-only search conditions
        const countryOnlyOr: any[] = [
          { country: locationRegex } // Search in country code (partial match)
        ];
        
        // Also try to convert location search term to country code and search for that
        const countryCode = getCountryCodeFromName(filters.location);
        if (countryCode) {
          const escapedCode = countryCode.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
          const countryCodeRegex = new RegExp(`^${escapedCode}$`, 'i');
          countryOnlyOr.push({ country: countryCodeRegex });
        }
        
        // Check if location search $or is at top level or already in $and (from keyword combination)
        if (queryFilter.$or) {
          // Location search created $or at top level - replace it with country-only search
          delete queryFilter.$or;
          
          queryFilter.$and = queryFilter.$and || [];
          queryFilter.$and.push({ city: cityRegex });
          queryFilter.$and.push({ $or: countryOnlyOr });
        } else if (queryFilter.$and) {
          // Location search is already in $and (combined with keyword)
          // Find and replace the location search $or condition with country-only version
          const andIndex = queryFilter.$and.findIndex((condition: any) => condition.$or);
          if (andIndex !== -1) {
            // Replace the location search $or with country-only version
            queryFilter.$and[andIndex] = { $or: countryOnlyOr };
          }
          queryFilter.$and.push({ city: cityRegex });
        } else {
          // Should not happen if location search was processed, but handle it
          queryFilter.$and = [
            { city: cityRegex },
            { $or: countryOnlyOr }
          ];
        }
      } else if (queryFilter.$and) {
        // Other AND conditions exist (e.g., from keyword filter)
        queryFilter.$and.push({ city: cityRegex });
      } else {
        // No location search - just apply city filter directly
        queryFilter.city = cityRegex;
      }
      }
    }

    // Country filter: exact match (normalized to uppercase, as stored in DB)
    if (filters.country) {
      const countryUpper = filters.country.trim().toUpperCase();
      queryFilter.country = countryUpper;
    }

    // Category filter: exact match in occupationalAreas array
    if (filters.category) {
      queryFilter.occupationalAreas = filters.category;
    }

    // Activity filter: exact match in sports array (maps to 'sport' field in Job model)
    if (activityValue) {
      queryFilter.sports = activityValue;
    }

    // Language filter: exact match in languages array
    if (filters.language) {
      queryFilter.languages = filters.language;
    }

    // Employment type filter: exact match on type field
    if (filters.employmentType) {
      queryFilter.type = filters.employmentType.trim();
    }

    // Phase 3B.1: when enforcement is enabled, require publicly-active jobs (Mongo-level).
    // Composes as outer $and so existing keyword/location $and/$or structure is preserved.
    // When enforcement is off, returns the same query object unchanged.
    const finalQueryFilter = andWithEnforcedPubliclyActiveJobFilter(
      queryFilter,
      now,
    );

    // Query to get jobs - Project only fields needed for list display
    // Include description when keyword filter is present (for search), otherwise exclude for performance
    const listProjection: any = {
      _id: 1,
      title: 1,
      company: 1,
      city: 1,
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
      languages: 1, // Needed for language filter
    };
    
    // Include description only if keyword filter is present (for search functionality)
    // Note: MongoDB can search description even without projecting it, but we include it
    // for potential client-side display of search highlights
    if (filters.keyword) {
      listProjection.description = 1;
    }

    // Fetch available categories (distinct occupationalAreas) using baseFilter = all filters
    // EXCEPT occupationalAreas. When category filter is present, this ensures the dropdown
    // stays populated even when 0 jobs match. Always run so dropdown has options on initial load.
    // Shallow-copy only works for flat filters; when enforcement wraps in $and, strip
    // occupationalAreas from the inner query object when present.
    const categoryMatchFilter = omitListingFilterKey(finalQueryFilter, 'occupationalAreas');
    const categoriesResult = await Job.collection
      .aggregate([
        { $match: categoryMatchFilter },
        { $unwind: '$occupationalAreas' },
        { $group: { _id: '$occupationalAreas' } },
      ])
      .maxTimeMS(5000)
      .toArray()
      .catch(() => []);

    const availableCategories: string[] = (
      categoriesResult as { _id: string }[]
    ).map((c) => c._id);

    // Fetch available employment types (distinct type) using baseFilter without type filter
    const employmentMatchFilter = omitListingFilterKey(finalQueryFilter, 'type');
    const employmentTypesResult = await Job.collection
      .aggregate([
        { $match: employmentMatchFilter },
        { $group: { _id: '$type' } },
        { $match: { _id: { $ne: null, $exists: true } } },
      ])
      .maxTimeMS(5000)
      .toArray()
      .catch(() => []);

    const availableEmploymentTypes: string[] = (
      employmentTypesResult as { _id: string }[]
    ).map((e) => e._id).filter(Boolean);

    console.log('[API /jobs] Building aggregation pipeline for optimized image selection...');
    
    // Build aggregation pipeline to select only one image per job
    const aggregationPipeline: any[] = [];
    
    // Stage 1: Match jobs with same filter as before (includes eligibility when enforce on)
    aggregationPipeline.push({ $match: finalQueryFilter });
    
    // Stage 2: Project only needed fields (same as listProjection)
    const projectStage: any = {
      _id: 1,
      title: 1,
      company: 1,
      city: 1,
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
      pictures: 1, // Keep for fallback
      createdAt: 1,
      updatedAt: 1,
      lastRecruiterEditAt: 1,
      languages: 1,
    };
    if (filters.keyword) {
      projectStage.description = 1;
    }
    aggregationPipeline.push({ $project: projectStage });
    
    // Stage 3: Lookup JobImage records for each job
    // Get collection name from model (MongoDB pluralizes and lowercases)
    const jobImageCollectionName = JobImage.collection.name;
    aggregationPipeline.push({
      $lookup: {
        from: jobImageCollectionName,
        localField: '_id',
        foreignField: 'jobId',
        as: 'jobImages',
        pipeline: [
          {
            $project: {
              imageUrl: 1,
              isHero: 1,
              order: 1,
            }
          },
          {
            $sort: {
              isHero: -1, // Hero images first (true = 1, false = 0, so -1 puts true first)
              order: 1,    // Then by order
            }
          }
        ]
      }
    });
    
    // Stage 4: Select the optimal image (hero or first)
    // First, extract imageUrl from jobImages array (already sorted: hero first, then by order)
    aggregationPipeline.push({
      $addFields: {
        jobImageUrls: {
          $map: {
            input: '$jobImages',
            as: 'img',
            in: '$$img.imageUrl'
          }
        }
      }
    });
    
    // Stage 5: Select the optimal image URL
    aggregationPipeline.push({
      $addFields: {
        selectedImage: {
          $cond: {
            if: { $gt: [{ $size: '$jobImageUrls' }, 0] },
            then: {
              // Use JobImage collection: hero image (first after sort) or first image by order
              $arrayElemAt: ['$jobImageUrls', 0]
            },
            else: {
              // Fallback to first image from pictures array
              $cond: {
                if: { $and: [{ $isArray: '$pictures' }, { $gt: [{ $size: '$pictures' }, 0] }] },
                then: { $arrayElemAt: ['$pictures', 0] },
                else: null
              }
            }
          }
        }
      }
    });
    
    // Stage 6: Replace pictures array with single image (or empty array)
    const finalProjection: any = {
      _id: 1,
      title: 1,
      company: 1,
      city: 1,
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
      pictures: {
        $cond: {
          if: { $ne: ['$selectedImage', null] },
          then: ['$selectedImage'], // Array with single image
          else: [] // Empty array
        }
      },
      createdAt: 1,
      updatedAt: 1,
      lastRecruiterEditAt: 1,
      languages: 1,
    };
    
    // Include description only if keyword filter is present
    if (filters.keyword) {
      finalProjection.description = 1;
    }
    
    aggregationPipeline.push({
      $project: finalProjection
    });
    
    // Stage 7: Sort by last recruiter edit (listing order); system updates (featured, visitCount, etc.) do not change this
    aggregationPipeline.push({ $sort: { lastRecruiterEditAt: -1, createdAt: -1 } });
    
    console.log('[API /jobs] Executing aggregation pipeline...');
    const aggregationPromise = collection.aggregate(aggregationPipeline)
      .maxTimeMS(10000)
      .toArray();

    const aggregationTimeout = new Promise<any[]>((_, reject) =>
      setTimeout(() => reject(new Error('Aggregation timeout after 10 seconds')), 10000)
    );

    let jobsWithoutPopulate: any[];
    try {
      console.log('[API /jobs] Starting Promise.race...');
      jobsWithoutPopulate = await Promise.race([
        aggregationPromise,
        aggregationTimeout,
      ]);
      const fetchTime = Date.now() - fetchStart;
      console.log(`[API /jobs] Aggregation pipeline succeeded, got ${jobsWithoutPopulate.length} jobs in ${fetchTime}ms`);

      // Filter on client side
      jobsWithoutPopulate = jobsWithoutPopulate.filter((job: any) => job.published !== false);
      console.log(`[API /jobs] Filtered to ${jobsWithoutPopulate.length} published jobs`);

      // Convert ObjectIds to strings
      jobsWithoutPopulate = jobsWithoutPopulate.map((job: any) => ({
        ...job,
        _id: job._id.toString(),
        recruiter: job.recruiter ? job.recruiter.toString() : null,
        companyId: job.companyId ? job.companyId.toString() : null,
      }));
    } catch (simpleError: any) {
      console.error('[API /jobs] Even simplest query failed:', simpleError.message);
      // If even the simplest query fails, return empty array
      console.log('[API /jobs] Returning empty jobs array');
      jobsWithoutPopulate = [];
    }
    const fetchTime = Date.now() - fetchStart;
    console.log(`[API /jobs] Fetched ${jobsWithoutPopulate.length} jobs in ${fetchTime}ms`);

    // Sort by last recruiter edit (listing order); fallback to createdAt for jobs without it
    jobsWithoutPopulate.sort((a: any, b: any) => {
      const dateA = new Date(a.lastRecruiterEditAt || a.createdAt || 0).getTime();
      const dateB = new Date(b.lastRecruiterEditAt || b.createdAt || 0).getTime();
      return dateB - dateA; // Descending (newest first)
    });
    console.log(`[API /jobs] Sorted ${jobsWithoutPopulate.length} jobs on client side`);

    // Populate recruiter info using native MongoDB lookup
    let jobs = jobsWithoutPopulate;
    if (jobsWithoutPopulate.length > 0 && jobsWithoutPopulate[0].recruiter) {
      console.log('[API /jobs] Populating recruiter info with native lookup...');
      const populateStart = Date.now();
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

          const populateTime = Date.now() - populateStart;
          console.log(`[API /jobs] Populated ${jobs.length} jobs in ${populateTime}ms`);
        } else {
          jobs = jobsWithoutPopulate;
        }
      } catch (populateError: any) {
        console.error('[API /jobs] Populate error:', populateError.message);
        // Continue without populate if it fails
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
            return {
              ...job,
              company: job.company || (company?.name ?? ''),
              companyPictures: company?.pictures ?? [],
              companyLogo: company?.logo ?? null,
            };
          });
        }
      } catch (companyError: any) {
        console.error('[API /jobs] Company populate error:', companyError.message);
      }
    }

    // Optimize images: Select only one image per job (hero if exists, otherwise first)
    if (jobs.length > 0) {
      const imageOptimizeStart = Date.now();
      try {
        const db = mongoose.connection.db;
        if (db) {
          const jobImageCollection = db.collection('jobimages');
          const jobIds = jobs.map((j: any) => new mongoose.Types.ObjectId(j._id));
          
          // Batch-fetch all hero images in one query
          const heroImages = await jobImageCollection.find({
            jobId: { $in: jobIds },
            isHero: true,
          })
            .project({ jobId: 1, imageUrl: 1 })
            .maxTimeMS(3000)
            .toArray();
          
          // Create map: jobId -> hero image URL
          const heroImageMap = new Map<string, string>();
          heroImages.forEach((img: any) => {
            const jobIdStr = img.jobId.toString();
            heroImageMap.set(jobIdStr, img.imageUrl);
          });
          
          // Transform jobs: replace pictures array with single selected image
          // Fallback: if job has no picture, use company's first picture or logo
          jobs = jobs.map((job: any) => {
            const jobIdStr = job._id.toString();
            let selectedImage: string | null = null;
            
            // Rule 1: If hero image exists, use it
            if (heroImageMap.has(jobIdStr)) {
              selectedImage = heroImageMap.get(jobIdStr)!;
            } 
            // Rule 2: Otherwise, use first image from Job.pictures array
            else if (job.pictures && Array.isArray(job.pictures) && job.pictures.length > 0) {
              selectedImage = job.pictures[0];
            }
            // Rule 3: Fallback to company's first picture
            else if (job.companyPictures && job.companyPictures.length > 0) {
              selectedImage = job.companyPictures[0];
            }
            // Rule 4: Fallback to company logo
            else if (job.companyLogo) {
              selectedImage = job.companyLogo;
            }
            
            // Return job with optimized pictures array (0 or 1 image); omit companyPictures/companyLogo from response
            const { companyPictures, companyLogo, ...rest } = job;
            return {
              ...rest,
              pictures: selectedImage ? [selectedImage] : [],
            };
          });
          
          const imageOptimizeTime = Date.now() - imageOptimizeStart;
          console.log(`[API /jobs] Optimized images for ${jobs.length} jobs in ${imageOptimizeTime}ms`);
        }
      } catch (imageError: any) {
        console.error('[API /jobs] Image optimization error:', imageError.message);
        // Continue without optimization if it fails (fallback to original behavior)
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

    const queryTime = Date.now() - queryStart;
    console.log(`[API /jobs] Total query time: ${queryTime}ms`);

    // Add cache headers - jobs can be cached for 5 minutes with stale-while-revalidate
    const cacheHeaders = CachePresets.short();

    return NextResponse.json({ jobs, availableCategories, availableEmploymentTypes }, {
      status: 200,
      headers: cacheHeaders,
    });
  } catch (error: unknown) {
    const errorMessage = error instanceof Error ? error.message : 'Unknown error';
    console.error('Error in /api/jobs:', error);
    // Provide more detailed error information
    const isTimeout = errorMessage.includes('timeout') || errorMessage.includes('timed out');
    const isConnectionError = errorMessage.includes('connection') || errorMessage.includes('ENOTFOUND');

    return NextResponse.json(
      {
        error: errorMessage,
        details: isTimeout
          ? 'Database connection timed out. Please check your MongoDB Atlas network access settings.'
          : isConnectionError
            ? 'Cannot connect to database. Please verify your MongoDB Atlas connection string and network access.'
            : 'Internal server error'
      },
      { status: 500 }
    );
  }
}

// Safeguard: Reject if request looks like a Stripe redirect (must not mutate jobs)
function rejectIfStripeRedirect(
  requestBody: Record<string, unknown>,
  searchParams: URLSearchParams
): { reject: true; message: string } | { reject: false } {
  if (
    requestBody.stripeSessionId !== undefined ||
    requestBody.stripePriceId !== undefined ||
    requestBody.lookup_key !== undefined
  ) {
    return {
      reject: true,
      message: 'Request must not contain Stripe session or price identifiers.',
    };
  }
  const checkout = requestBody.checkout ?? searchParams.get('checkout');
  if (checkout === 'success' || checkout === 'cancel' || checkout === 'cancelled') {
    return {
      reject: true,
      message: 'Stripe redirects must not mutate jobs. Use the safe return page.',
    };
  }
  return { reject: false };
}

// POST - Create a new job (recruiters for self; admins may set recruiterId for any recruiter)
export async function POST(request: NextRequest) {
  try {
    const user = await requireRole(request, ['recruiter', 'admin']);
    await connectDB();

    const requestBody = await request.json();
    const stripeGuard = rejectIfStripeRedirect(
      requestBody as Record<string, unknown>,
      request.nextUrl.searchParams
    );
    if (stripeGuard.reject) {
      console.warn(
        '[jobs POST] Rejected request: Stripe redirects must not mutate jobs.',
        { message: stripeGuard.message }
      );
      return NextResponse.json({ error: stripeGuard.message }, { status: 400 });
    }

    // Safeguard: Reject requests that include deprecated `location` field
    if (requestBody.location !== undefined) {
      return NextResponse.json(
        { error: 'The `location` field has been deprecated. Please use `city` instead.' },
        { status: 400 }
      );
    }
    
    // Safeguard: Reject requests that include system-managed date fields
    if (
      requestBody.datePosted !== undefined ||
      requestBody.validThrough !== undefined ||
      requestBody.lastConfirmedAt !== undefined ||
      requestBody.lastConfirmedBy !== undefined ||
      requestBody.expiredAt !== undefined
    ) {
      return NextResponse.json(
        {
          error:
            'The `datePosted`, `validThrough`, confirmation and expiry fields are system-managed and cannot be set manually.',
        },
        { status: 400 }
      );
    }

    const {
      title,
      description,
      company,
      city,
      country,
      salary,
      type,
      languages,
      qualifications,
      sports,
      occupationalAreas,
      pictures,
      heroImageIndex,
      applyViaATS,
      applyByEmail,
      applyByWebsite,
      applyByWhatsApp,
      applicationEmail,
      applicationWebsite,
      applicationWhatsApp,
      recruiterId: recruiterIdBody,
      status: statusBody,
      experienceLevel: experienceLevelFromBody,
      closesAt: closesAtBody,
    } = requestBody;

    // Validate required fields - check for empty strings and whitespace
    const requiredFields: { [key: string]: string } = {};
    if (!title || !title.trim()) requiredFields.title = 'Job Title';
    if (!description || !description.trim()) requiredFields.description = 'Description';
    if (!company || !company.trim()) requiredFields.company = 'Company';
    if (!city || !city.trim()) requiredFields.city = 'City';
    if (!country || !country.trim()) requiredFields.country = 'Country (ISO code)';
    if (!type || !type.trim()) requiredFields.type = 'Employment Type';
    if (!occupationalAreas || !Array.isArray(occupationalAreas) || occupationalAreas.length === 0) {
      requiredFields.category = 'Job Category';
    }
    
    if (Object.keys(requiredFields).length > 0) {
      const missingFields = Object.values(requiredFields).join(', ');
      return NextResponse.json(
        { error: `Missing required fields: ${missingFields}` },
        { status: 400 }
      );
    }

    // Validate pictures array length
    if (pictures !== undefined && Array.isArray(pictures) && pictures.length > 3) {
      return NextResponse.json(
        { error: 'Maximum 3 pictures allowed' },
        { status: 400 }
      );
    }

    // Validate job categories - ensure all categories are valid
    if (occupationalAreas !== undefined && Array.isArray(occupationalAreas)) {
      const invalidCategories = occupationalAreas.filter(
        (category: string) => !isValidJobCategory(category)
      );
      if (invalidCategories.length > 0) {
        return NextResponse.json(
          { message: 'Invalid job category' },
          { status: 400 }
        );
      }
    }

    // Normalize country: trim and uppercase, or set to null if empty
    const normalizedCountry = country?.trim() ? country.trim().toUpperCase() : null;

    // Normalize employment type: lowercase, hyphens to underscores (e.g. full-time → full_time)
    const normalizedType = normalizeEmploymentType(type);

    // Experience level: UI may send an array (first wins) or a string; must match Job schema enum
    let experienceLevelResolved: (typeof EXPERIENCE_LEVELS)[number] | undefined;
    if (experienceLevelFromBody !== undefined) {
      const raw = Array.isArray(experienceLevelFromBody)
        ? experienceLevelFromBody.length > 0
          ? String(experienceLevelFromBody[0])
          : undefined
        : typeof experienceLevelFromBody === 'string' && experienceLevelFromBody.trim()
          ? experienceLevelFromBody.trim()
          : undefined;
      if (raw && (EXPERIENCE_LEVELS as readonly string[]).includes(raw)) {
        experienceLevelResolved = raw as (typeof EXPERIENCE_LEVELS)[number];
      }
    }

    // --- Target recruiter (admin assigns any recruiter; recruiter only self) ---
    let targetRecruiterId: mongoose.Types.ObjectId;
    if (user.role === 'admin') {
      if (
        !recruiterIdBody ||
        typeof recruiterIdBody !== 'string' ||
        !mongoose.Types.ObjectId.isValid(recruiterIdBody)
      ) {
        return NextResponse.json(
          { error: 'recruiterId is required and must be a valid id when creating a job as admin' },
          { status: 400 }
        );
      }
      targetRecruiterId = new mongoose.Types.ObjectId(recruiterIdBody);
    } else {
      if (!user.userId) {
        return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
      }
      if (
        recruiterIdBody !== undefined &&
        recruiterIdBody !== null &&
        String(recruiterIdBody) !== String(user.userId)
      ) {
        return NextResponse.json(
          { error: 'Recruiters may only create jobs for themselves' },
          { status: 403 }
        );
      }
      targetRecruiterId = new mongoose.Types.ObjectId(user.userId);
    }

    const recruiterDoc = await User.findById(targetRecruiterId).select('role companyId').lean();
    if (!recruiterDoc) {
      return NextResponse.json({ error: 'Recruiter not found' }, { status: 404 });
    }
    if (recruiterDoc.role !== 'recruiter') {
      return NextResponse.json(
        { error: 'Selected user must have role recruiter' },
        { status: 400 }
      );
    }

    let companyId = recruiterDoc.companyId ?? undefined;
    if (companyId === undefined) {
      const recruiterCompany = await Company.findOne({ ownerRecruiter: targetRecruiterId });
      companyId = recruiterCompany ? (recruiterCompany._id as mongoose.Types.ObjectId) : undefined;
    }
    if (!companyId) {
      return NextResponse.json(
        { error: 'Recruiter has no company; complete company profile first.' },
        { status: 400 }
      );
    }

    // draft | published — recruiters default to published (backward compatible); admins default to draft
    let resolvedStatus: 'draft' | 'published';
    if (statusBody === 'draft' || statusBody === 'published') {
      resolvedStatus = statusBody;
    } else if (user.role === 'admin') {
      resolvedStatus = 'draft';
    } else {
      resolvedStatus = 'published';
    }
    const isPublished = resolvedStatus === 'published';
    const createdByAdmin = user.role === 'admin';

    const now = new Date();
    let closesAt: Date | null | undefined = undefined;
    if (closesAtBody !== undefined) {
      if (closesAtBody === null || closesAtBody === '') {
        closesAt = null;
      } else {
        const parsedClosesAt = parseOptionalDate(closesAtBody);
        if (!parsedClosesAt) {
          return NextResponse.json(
            { error: 'Invalid closesAt date' },
            { status: 400 }
          );
        }
        closesAt = parsedClosesAt;
      }
    }

    const job = await Job.create({
      title,
      description: sanitizeJobDescription(String(description ?? '')),
      company,
      city,
      country: normalizedCountry,
      salary,
      type: normalizedType,
      recruiter: targetRecruiterId,
      companyId,
      languages: languages || [],
      qualifications: qualifications || [],
      sports: sports || [],
      occupationalAreas: occupationalAreas || [],
      experienceLevel: experienceLevelResolved,
      experience: experienceLevelResolved,
      pictures: pictures || [],
      applyViaATS: applyViaATS !== undefined ? applyViaATS === true : true,
      applyByEmail: applyByEmail === true,
      applyByWebsite: applyByWebsite === true,
      applyByWhatsApp: applyByWhatsApp === true,
      applicationEmail: applicationEmail || undefined,
      applicationWebsite: normalizeUrl(applicationWebsite),
      applicationWhatsApp: applicationWhatsApp || undefined,
      status: resolvedStatus,
      published: isPublished,
      publishedAt: isPublished ? now : null,
      datePosted: isPublished ? now : undefined,
      // Only set on first publish; omit for drafts so legacy-equivalent drafts stay unset
      ...(isPublished ? { validThrough: calculateValidityEnd(now) } : {}),
      ...(closesAt !== undefined ? { closesAt } : {}),
      lastRecruiterEditAt: now,
      talentMatchEmailDueAt: isPublished ? computeTalentMatchEmailDueAt(now) : null,
      createdByAdmin,
    });

    // Geocode location for map pin (city + country → coordinates; fallback to country centroid on map if null)
    const coords = await geocodeJobLocation(city, normalizedCountry);
    if (coords) {
      await Job.updateOne(
        { _id: job._id },
        { $set: { coordinates: coords } }
      );
    }

    // Save images to JobImage collection with isHero flag
    if (pictures && Array.isArray(pictures) && pictures.length > 0) {
      // Validate: ensure only one hero image (keep last if multiple specified)
      let heroIndex: number | null = null;
      if (heroImageIndex !== undefined && heroImageIndex !== null) {
        // Validate heroImageIndex is within bounds
        if (heroImageIndex >= 0 && heroImageIndex < pictures.length) {
          heroIndex = heroImageIndex;
        }
      }
      
      const jobImages = pictures.map((imageUrl: string, index: number) => ({
        jobId: job._id,
        imageUrl,
        order: index,
        isHero: heroIndex !== null && index === heroIndex,
      }));
      
      await JobImage.insertMany(jobImages);
      
      // Validation safeguard: ensure only one hero image exists (keep last if multiple)
      const heroImages = await JobImage.find({ jobId: job._id, isHero: true }).sort({ order: -1 });
      if (heroImages.length > 1) {
        // Keep the last one (highest order), unset others
        const lastHero = heroImages[0];
        await JobImage.updateMany(
          { jobId: job._id, isHero: true, _id: { $ne: lastHero._id } },
          { $set: { isHero: false } }
        );
      }
    }

    let populatedJob = await Job.findById(job._id)
      .populate('recruiter', 'name email')
      .populate('companyId', 'name logo website address');

    try {
      if (isPublished) {
        const fbResult = await postJobToFacebook({
          _id: String(job._id),
          title: job.title,
          city: job.city,
          country: job.country,
          description: job.description,
          company,
        });
        if (fbResult?.id && typeof fbResult.id === 'string') {
          await Job.updateOne(
            { _id: job._id },
            { $set: { facebookPostId: fbResult.id } }
          );
          populatedJob = await Job.findById(job._id)
            .populate('recruiter', 'name email')
            .populate('companyId', 'name logo website address');
        }
      }
    } catch (err) {
      console.error('[facebook] auto-post failed:', err);
    }

    if (isPublished) {
      try {
        const recruiterForEmail = await User.findById(targetRecruiterId).select('name email').lean();
        if (recruiterForEmail?.email) {
          const { jobUrl, dashboardUrl } = buildJobPostedConfirmationUrls(
            job.title,
            job.country,
            String(job._id)
          );
          if (createdByAdmin) {
            const companyDoc = await Company.findById(companyId).select('name').lean();
            const companyName =
              companyDoc?.name?.trim() || (typeof company === 'string' ? company.trim() : '') || 'your company';
            const result = await sendAdminPostedJobEmail({
              recruiterName: recruiterForEmail.name ?? undefined,
              recruiterEmail: recruiterForEmail.email,
              companyName,
              jobTitle: job.title,
              jobUrl,
              dashboardUrl,
              recruiterUserId: targetRecruiterId.toString(),
            });
            if (result.success) {
              console.log(`[Email] Admin-created job outreach sent to ${recruiterForEmail.email}`);
            } else {
              console.error(
                `[Email] Admin-created job outreach failed for ${recruiterForEmail.email}:`,
                result.error ?? 'unknown error'
              );
            }
          } else {
            const result = await sendJobPostedConfirmation({
              recruiterEmail: recruiterForEmail.email,
              recruiterName: recruiterForEmail.name ?? undefined,
              recruiterUserId: targetRecruiterId.toString(),
              jobTitle: job.title,
              jobUrl,
              dashboardUrl,
            });
            if (result.success) {
              console.log(`[Email] Job confirmation sent for job ${job._id}`);
            } else {
              console.error(
                `[Email] Job confirmation failed for job ${job._id}:`,
                result.error ?? 'unknown error'
              );
            }
          }
        } else {
          console.warn(`[Email] Skipped job posted email for job ${job._id}: recruiter has no email`);
        }
      } catch (error) {
        console.error('Failed to send job confirmation email', error);
      }
    }

    revalidateJobPages({ _id: String(job._id), title: job.title, country: job.country });

    return NextResponse.json(
      { message: 'Job created successfully', job: populatedJob },
      { status: 201 }
    );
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

