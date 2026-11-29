import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import CV from '@/models/CV';
import { requireRole } from '@/lib/auth';
import { isExperienceLevel, isAvailability, isWorkArea } from '@/lib/domainTypes';
import { applyTalentNetworkFieldsToCv } from '@/lib/talentNetwork/applyToCv';
import { processReferenceVerificationRequestsForCvId } from '@/lib/talentNetwork/runReferenceVerificationAfterSave';
import { applyWorkLocationFieldsToCv } from '@/lib/workLocation';
import { applyProfileHeadlineRules } from '@/lib/talentNetwork/applyProfileHeadline';
import { touchProfessionalProfileUpdatedAt } from '@/lib/talentNetwork/touchProfessionalProfileUpdatedAt';
import { stampFirstSearchableAtOnDoc } from '@/lib/firstSearchableAt';

// GET - Get a single CV by ID (admin only)
export async function GET(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireRole(request, ['admin']);
    await connectDB();
    const { id } = await params;

    const cv = await CV.findById(id).populate('jobSeeker', 'name email');

    if (!cv) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    return NextResponse.json({ cv }, { status: 200 });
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

// PUT - Update a CV by ID (admin only)
export async function PUT(
  request: NextRequest,
  { params }: { params: Promise<{ id: string }> }
) {
  try {
    await requireRole(request, ['admin']);
    await connectDB();
    const { id } = await params;

    const cv = await CV.findById(id);

    if (!cv) {
      return NextResponse.json({ error: 'Profile not found' }, { status: 404 });
    }

    const previousAvailability = cv.availability;
    const wasPublished = cv.published === true;

    const body = await request.json();
    const {
      fullName,
      email,
      phone,
      address,
      summary,
      experience,
      education,
      skills,
      certifications,
      professionalCertifications,
      experienceAndSkill,
      languages,
      lookingForWorkInAreas,
      experienceLevel,
      availability,
      published,
      featured,
    } = body;

    // Allow featured-only update (admin toggle from list)
    const updateKeys = Object.keys(body).filter((key) => body[key] !== undefined);
    const isFeaturedOnlyUpdate = updateKeys.length === 1 && updateKeys[0] === 'featured';

    // Validate required fields (skip for featured-only update)
    if (!isFeaturedOnlyUpdate && (!fullName || !email)) {
      return NextResponse.json(
        { error: 'Full name and email are required' },
        { status: 400 }
      );
    }

    // Validate experience level enum
    if (experienceLevel && !isExperienceLevel(experienceLevel)) {
      return NextResponse.json(
        { error: `Invalid experience level. Valid values are: entry, intermediate, experienced, senior` },
        { status: 400 }
      );
    }

    // Validate availability enum
    if (availability && !isAvailability(availability)) {
      return NextResponse.json(
        { error: `Invalid availability. Valid values are: available_now, available_soon, seasonal, not_available` },
        { status: 400 }
      );
    }

    // Validate work areas
    if (lookingForWorkInAreas && Array.isArray(lookingForWorkInAreas)) {
      for (const area of lookingForWorkInAreas) {
        if (!isWorkArea(area)) {
          return NextResponse.json(
            { error: `Invalid work area: ${area}` },
            { status: 400 }
          );
        }
      }
    }

    // Update CV fields
    if (fullName !== undefined) cv.fullName = fullName;
    if (email !== undefined) cv.email = email;
    if (phone !== undefined) cv.phone = phone;
    if (address !== undefined) cv.address = address;
    if (summary !== undefined) cv.summary = summary;
    if (experience !== undefined) cv.experience = experience || [];
    if (education !== undefined) cv.education = education || [];
    if (skills !== undefined) cv.skills = skills || [];
    if (certifications !== undefined) cv.certifications = certifications || [];
    if (professionalCertifications !== undefined) cv.professionalCertifications = professionalCertifications || [];
    if (experienceAndSkill !== undefined) cv.experienceAndSkill = experienceAndSkill || [];
    if (languages !== undefined) cv.languages = languages || [];
    if (lookingForWorkInAreas !== undefined) cv.lookingForWorkInAreas = lookingForWorkInAreas || [];
    if (experienceLevel !== undefined) cv.experienceLevel = experienceLevel;
    if (availability !== undefined) cv.availability = availability;
    if (published !== undefined) cv.published = published;
    if (body.pictures !== undefined) cv.pictures = body.pictures || [];

    // Update featured flag (admin can feature/unfeature any CV)
    if (featured !== undefined) {
      cv.featured = featured === true;
    }

    const applied = applyTalentNetworkFieldsToCv(cv, body, {
      forceSchemaVersion: body.profileSchemaVersion === 2 ? 2 : undefined,
      seekerEmails: [typeof cv.email === 'string' ? cv.email : undefined],
    });
    if (!applied.ok) {
      return NextResponse.json({ error: applied.error }, { status: 400 });
    }

    const workLocationApplied = applyWorkLocationFieldsToCv(cv, body);
    if (!workLocationApplied.ok) {
      return NextResponse.json({ error: workLocationApplied.error }, { status: 400 });
    }

    if (body.profileHeadline !== undefined) {
      const headlineApplied = await applyProfileHeadlineRules(cv, body, {
        mode: 'update',
        forceManual: true,
      });
      if (!headlineApplied.ok) {
        return NextResponse.json({ error: headlineApplied.error }, { status: 400 });
      }
    }

    touchProfessionalProfileUpdatedAt(cv, body);

    // Stamp independently of Talent Alert enqueue (set-once; no overwrite).
    stampFirstSearchableAtOnDoc(cv);

    await cv.save();

    if (cv.profileSchemaVersion === 2) {
      await processReferenceVerificationRequestsForCvId(cv._id);
    }

    if (!wasPublished && cv.published !== false) {
      const { triggerTalentAlertEnqueueAsync } = await import(
        '@/lib/talentAlerts/enqueueTalentAlertEvents'
      );
      triggerTalentAlertEnqueueAsync(String(cv._id));
    }

    if (availability !== undefined && previousAvailability !== cv.availability) {
      const { onCvAvailabilityChanged } = await import(
        '@/lib/talentAlerts/favouriteAvailability'
      );
      const { triggerImmediateTalentAlertProcessing } = await import(
        '@/lib/talentAlerts/enqueueTalentAlertEvents'
      );
      void onCvAvailabilityChanged(
        String(cv._id),
        previousAvailability,
        cv.availability
      ).then((result) => {
        if (result.immediateRecruiterIds.length > 0) {
          triggerImmediateTalentAlertProcessing(
            String(cv._id),
            result.immediateRecruiterIds
          );
        }
      });
    }

    const responseCv =
      cv.profileSchemaVersion === 2 ? await CV.findById(cv._id) : cv;

    return NextResponse.json(
      { message: 'Profile updated successfully', cv: responseCv ?? cv },
      { status: 200 }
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
