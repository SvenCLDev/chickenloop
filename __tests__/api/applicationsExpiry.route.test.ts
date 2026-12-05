/**
 * Phase 3B.3 — job-seeker application eligibility under JOB_EXPIRY_ENFORCE (mocked; no live MongoDB).
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

const mockRequireAuthAsync = jest.fn();
jest.mock('@/lib/auth', () => ({
  requireAuthAsync: (...args: unknown[]) => mockRequireAuthAsync(...args),
  requireRole: jest.fn(),
}));

jest.mock('@/lib/email', () => ({
  sendEmailAsync: jest.fn(),
  EmailCategory: { IMPORTANT_TRANSACTIONAL: 'IMPORTANT_TRANSACTIONAL' },
}));

jest.mock('@/lib/emailTemplates', () => ({
  getCandidateAppliedEmail: jest.fn(() => ({
    subject: 's',
    html: 'h',
    text: 't',
  })),
  getRecruiterContactedEmail: jest.fn(),
}));

jest.mock('@/lib/applicationUtils', () => ({
  guardAgainstRecruiterNotesLeak: jest.fn(),
}));

const mockJobFindById = jest.fn();
const mockJobFindOne = jest.fn();
const mockApplicationFindOne = jest.fn();
const mockApplicationCreate = jest.fn();

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findById: (...args: unknown[]) => mockJobFindById(...args),
    findOne: (...args: unknown[]) => mockJobFindOne(...args),
  },
}));

jest.mock('@/models/Application', () => ({
  __esModule: true,
  default: {
    findOne: (...args: unknown[]) => mockApplicationFindOne(...args),
    create: (...args: unknown[]) => mockApplicationCreate(...args),
    findById: jest.fn(),
  },
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

import { NextRequest } from 'next/server';
import mongoose from 'mongoose';
import {
  JOB_EXPIRED_CODE,
  JOB_EXPIRED_MESSAGE,
  JOB_EXPIRY_ENFORCE_ENV,
} from '@/lib/jobs/jobValidity';

function chainable(result: unknown) {
  const chain: Record<string, unknown> = {};
  chain.select = jest.fn(() => chain);
  chain.populate = jest.fn(() => chain);
  chain.lean = jest.fn(async () => result);
  // Allow await on the chain itself (findById without lean in some paths)
  (chain as { then?: unknown }).then = (
    resolve: (v: unknown) => unknown,
    reject?: (e: unknown) => unknown,
  ) => Promise.resolve(result).then(resolve, reject);
  return chain;
}

describe('Phase 3B.3 applications POST expiry gate', () => {
  const jobId = new mongoose.Types.ObjectId().toString();
  const originalFlag = process.env[JOB_EXPIRY_ENFORCE_ENV];
  const past = new Date('2020-01-01T00:00:00.000Z');
  const future = new Date('2099-01-01T00:00:00.000Z');

  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireAuthAsync.mockResolvedValue({
      userId: new mongoose.Types.ObjectId().toString(),
      role: 'job-seeker',
    });
    mockApplicationFindOne.mockReturnValue(chainable(null));
  });

  afterEach(() => {
    if (originalFlag === undefined) {
      delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    } else {
      process.env[JOB_EXPIRY_ENFORCE_ENV] = originalFlag;
    }
  });

  async function postApply(body: Record<string, unknown>) {
    const { POST } = await import('@/app/api/applications/route');
    const req = new NextRequest('http://localhost/api/applications', {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    return POST(req);
  }

  it('enforcement off: expired dates still allow apply (legacy)', async () => {
    delete process.env[JOB_EXPIRY_ENFORCE_ENV];
    const jobDoc = {
      _id: jobId,
      published: true,
      validThrough: past,
      closesAt: null,
      recruiter: new mongoose.Types.ObjectId(),
      title: 'Instructor',
      city: 'Lagos',
      companyId: { name: 'Co' },
    };
    mockJobFindById.mockReturnValue(chainable(jobDoc));
    mockJobFindOne.mockReturnValue(chainable({ _id: jobId }));
    mockApplicationCreate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: 'applied',
    });

    const res = await postApply({ jobId, validThrough: future });
    expect(res.status).toBe(201);
    expect(mockApplicationCreate).toHaveBeenCalled();
  });

  it('enforcement on: rejects expired job with 410 and does not create application', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    const jobDoc = {
      _id: jobId,
      published: true,
      validThrough: past,
      closesAt: null,
      recruiter: new mongoose.Types.ObjectId(),
      title: 'Instructor',
      city: 'Lagos',
      companyId: { name: 'Co' },
    };
    mockJobFindById.mockReturnValue(chainable(jobDoc));

    const res = await postApply({
      jobId,
      // Client-supplied future validity must not bypass server check
      validThrough: future.toISOString(),
      closesAt: future.toISOString(),
      published: true,
    });
    expect(res.status).toBe(410);
    const data = await res.json();
    expect(data.code).toBe(JOB_EXPIRED_CODE);
    expect(data.error).toBe(JOB_EXPIRED_MESSAGE);
    expect(mockApplicationCreate).not.toHaveBeenCalled();
    expect(mockJobFindOne).not.toHaveBeenCalled();
  });

  it('enforcement on: rejects unpublished with 404 and does not create', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    mockJobFindById.mockReturnValue(
      chainable({
        _id: jobId,
        published: false,
        validThrough: future,
        recruiter: new mongoose.Types.ObjectId(),
      }),
    );

    const res = await postApply({ jobId });
    expect(res.status).toBe(404);
    expect(mockApplicationCreate).not.toHaveBeenCalled();
  });

  it('enforcement on: grandfathered null validThrough remains eligible', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    const jobDoc = {
      _id: jobId,
      published: true,
      validThrough: null,
      closesAt: null,
      recruiter: new mongoose.Types.ObjectId(),
      title: 'Instructor',
      city: 'Lagos',
      companyId: { name: 'Co' },
    };
    mockJobFindById.mockReturnValue(chainable(jobDoc));
    mockJobFindOne.mockReturnValue(chainable({ _id: jobId }));
    mockApplicationCreate.mockResolvedValue({
      _id: new mongoose.Types.ObjectId(),
      status: 'applied',
    });

    const res = await postApply({ jobId });
    expect(res.status).toBe(201);
    expect(mockApplicationCreate).toHaveBeenCalled();
    expect(mockJobFindOne).toHaveBeenCalled();
  });

  it('enforcement on: race re-check failure returns 410 without create', async () => {
    process.env[JOB_EXPIRY_ENFORCE_ENV] = 'true';
    const jobDoc = {
      _id: jobId,
      published: true,
      validThrough: future,
      closesAt: null,
      recruiter: new mongoose.Types.ObjectId(),
      title: 'Instructor',
      city: 'Lagos',
      companyId: { name: 'Co' },
    };
    mockJobFindById
      .mockReturnValueOnce(chainable(jobDoc))
      // second findById for latest after failed findOne
      .mockReturnValueOnce(
        chainable({
          published: true,
          validThrough: past,
          closesAt: null,
        }),
      );
    mockJobFindOne.mockReturnValue(chainable(null));

    const res = await postApply({ jobId });
    expect(res.status).toBe(410);
    expect(mockApplicationCreate).not.toHaveBeenCalled();
  });
});
