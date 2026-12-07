import {
  mapFavouriteJobForResponse,
} from '@/lib/jobs/favouriteJobsResponse';
import { JOB_EXPIRY_ENFORCE_ENV } from '@/lib/jobs/jobValidity';

describe('mapFavouriteJobForResponse', () => {
  const past = new Date('2020-01-01T00:00:00.000Z');
  const future = new Date('2099-01-01T00:00:00.000Z');
  const now = new Date('2026-06-15T12:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  const baseJob = {
    _id: 'abc',
    title: 'Instructor',
    type: 'full_time',
    published: true as boolean | null,
    validThrough: future as Date | null,
    closesAt: null as Date | null,
    createdAt: future,
  };

  it('omits eligibility fields when enforce is off', () => {
    delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    const payload = mapFavouriteJobForResponse(
      { ...baseJob, validThrough: past },
      [],
      now,
    );
    expect(payload).not.toHaveProperty('softExpired');
    expect(payload).not.toHaveProperty('acceptingApplications');
  });

  it('marks past validThrough as soft-expired when enforce is on', () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    const payload = mapFavouriteJobForResponse(
      { ...baseJob, validThrough: past },
      ['img.png'],
      now,
    );
    expect(payload.softExpired).toBe(true);
    expect(payload.acceptingApplications).toBe(false);
    expect(payload.pictures).toEqual(['img.png']);
  });
});
