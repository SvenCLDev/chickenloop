/**
 * Phase 3B.4 — Favourites API expiry integration (mocked; no live MongoDB).
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

const mockRequireRole = jest.fn();
jest.mock('@/lib/auth', () => ({
  requireRole: (...args: unknown[]) => mockRequireRole(...args),
  requireAuthAsync: jest.fn(),
}));

const mockUserSave = jest.fn();
const mockUserFindById = jest.fn();
jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockUserFindById(...args),
  },
}));

const mockJobFind = jest.fn();
const mockJobFindById = jest.fn();
jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    find: (...args: unknown[]) => mockJobFind(...args),
    findById: (...args: unknown[]) => mockJobFindById(...args),
  },
}));

jest.mock('mongoose', () => {
  const actual = jest.requireActual('mongoose');
  return {
    ...actual,
    connection: { db: null },
  };
});

import { NextRequest } from 'next/server';
import mongoose from 'mongoose';
import { JOB_EXPIRY_ENFORCE_ENV } from '@/lib/jobs/jobValidity';

function jobFindChain(result: unknown[]) {
  const chain: Record<string, unknown> = {};
  chain.populate = jest.fn(() => chain);
  chain.sort = jest.fn(() => chain);
  chain.lean = jest.fn(async () => result);
  return chain;
}

describe('Phase 3B.4 GET /api/jobs/favourites expiry', () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const activeId = new mongoose.Types.ObjectId();
  const expiredId = new mongoose.Types.ObjectId();
  const unpublishedId = new mongoose.Types.ObjectId();
  const grandfatherId = new mongoose.Types.ObjectId();
  const past = new Date('2020-01-01T00:00:00.000Z');
  const future = new Date('2099-01-01T00:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireRole.mockResolvedValue({ userId, role: 'job-seeker' });
    mockUserSave.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  function mockFavourites(ids: mongoose.Types.ObjectId[]) {
    // User.findById(...).select('favouriteJobs') — GET must not save
    mockUserFindById.mockReturnValue({
      select: jest.fn(async () => ({
        favouriteJobs: ids,
        save: mockUserSave,
      })),
    });
  }

  async function getFavourites() {
    const { GET } = await import('@/app/api/jobs/favourites/route');
    const req = new NextRequest('http://localhost/api/jobs/favourites');
    return GET(req);
  }

  it('flag disabled: response omits softExpired/acceptingApplications (legacy shape)', async () => {
    delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    mockFavourites([expiredId]);
    mockJobFind.mockReturnValue(
      jobFindChain([
        {
          _id: expiredId,
          title: 'Expired Job',
          published: true,
          validThrough: past,
          closesAt: null,
          type: 'full_time',
          city: 'Tarifa',
          createdAt: past,
          updatedAt: past,
          pictures: [],
        },
      ]),
    );

    const res = await getFavourites();
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0]).not.toHaveProperty('softExpired');
    expect(body.jobs[0]).not.toHaveProperty('acceptingApplications');
    expect(body.jobs[0].title).toBe('Expired Job');
    expect(mockUserSave).not.toHaveBeenCalled();
  });

  it('flag enabled: active published favourite is returned as active', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockFavourites([activeId]);
    mockJobFind.mockReturnValue(
      jobFindChain([
        {
          _id: activeId,
          title: 'Active Job',
          published: true,
          validThrough: future,
          closesAt: null,
          type: 'full_time',
          createdAt: future,
          pictures: [],
        },
      ]),
    );

    const res = await getFavourites();
    const body = await res.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].softExpired).toBe(false);
    expect(body.jobs[0].acceptingApplications).toBe(true);
  });

  it('flag enabled: expired published favourite is still returned and marked expired', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockFavourites([expiredId]);
    mockJobFind.mockReturnValue(
      jobFindChain([
        {
          _id: expiredId,
          title: 'Soft Expired',
          published: true,
          validThrough: past,
          closesAt: null,
          type: 'full_time',
          createdAt: past,
          pictures: [],
        },
      ]),
    );

    const res = await getFavourites();
    const body = await res.json();
    expect(body.jobs).toHaveLength(1);
    expect(body.jobs[0].softExpired).toBe(true);
    expect(body.jobs[0].acceptingApplications).toBe(false);
  });

  it('flag enabled: unpublished favourites remain excluded from displayed results', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockFavourites([activeId, unpublishedId]);
    // Job.find already filters published $ne false — simulate DB returning only published
    mockJobFind.mockImplementation((query: { published?: unknown; _id?: unknown }) => {
      expect(query.published).toEqual({ $ne: false });
      return jobFindChain([
        {
          _id: activeId,
          title: 'Still Live',
          published: true,
          validThrough: future,
          type: 'full_time',
          createdAt: future,
          pictures: [],
        },
      ]);
    });

    const res = await getFavourites();
    const body = await res.json();
    expect(body.jobs).toHaveLength(1);
    expect(String(body.jobs[0]._id)).toBe(String(activeId));
  });

  it('flag enabled: missing validThrough follows grandfather mode (active)', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockFavourites([grandfatherId]);
    mockJobFind.mockReturnValue(
      jobFindChain([
        {
          _id: grandfatherId,
          title: 'Legacy',
          published: true,
          validThrough: null,
          closesAt: null,
          type: 'full_time',
          createdAt: past,
          pictures: [],
        },
      ]),
    );

    const res = await getFavourites();
    const body = await res.json();
    expect(body.jobs[0].softExpired).toBe(false);
    expect(body.jobs[0].acceptingApplications).toBe(true);
  });

  it('GET does not modify favourite relationships', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockFavourites([activeId, expiredId]);
    mockJobFind.mockReturnValue(jobFindChain([]));

    await getFavourites();
    expect(mockUserSave).not.toHaveBeenCalled();
  });
});

describe('Phase 3B.4 POST /api/jobs/[id]/favourite toggle', () => {
  const userId = new mongoose.Types.ObjectId().toString();
  const jobId = new mongoose.Types.ObjectId();
  const past = new Date('2020-01-01T00:00:00.000Z');
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireRole.mockResolvedValue({ userId, role: 'job-seeker' });
    mockUserSave.mockResolvedValue(undefined);
  });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  async function toggle(id: string) {
    const { POST } = await import('@/app/api/jobs/[id]/favourite/route');
    const req = new NextRequest(`http://localhost/api/jobs/${id}/favourite`, {
      method: 'POST',
    });
    return POST(req, { params: Promise.resolve({ id }) });
  }

  it('removing an expired favourite still works', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockJobFindById.mockResolvedValue({
      _id: jobId,
      published: true,
      validThrough: past,
    });
    mockUserFindById.mockResolvedValue({
      favouriteJobs: [jobId],
      save: mockUserSave,
    });

    const res = await toggle(jobId.toString());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.isFavourite).toBe(false);
    expect(body.message).toMatch(/Removed/i);
    expect(mockUserSave).toHaveBeenCalled();
  });

  it('removing an unpublished favourite still works', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockJobFindById.mockResolvedValue({
      _id: jobId,
      published: false,
    });
    mockUserFindById.mockResolvedValue({
      favouriteJobs: [jobId],
      save: mockUserSave,
    });

    const res = await toggle(jobId.toString());
    expect(res.status).toBe(200);
    const body = await res.json();
    expect(body.isFavourite).toBe(false);
    expect(mockUserSave).toHaveBeenCalled();
  });
});
