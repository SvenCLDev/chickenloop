/**
 * @jest-environment node
 */
import { NextRequest } from 'next/server';
import { POST } from '@/app/api/recruiter/jobs/[jobId]/confirm/route';
import { requireRole } from '@/lib/auth';
import { confirmJobOwnedByRecruiter } from '@/lib/jobs/confirmJob';
import {
  CLOSING_DATE_PASSED_CODE,
  CLOSING_DATE_PASSED_MESSAGE,
} from '@/lib/jobs/jobValidity';

jest.mock('@/lib/auth', () => ({
  requireRole: jest.fn(),
}));

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn(async () => undefined),
}));

jest.mock('@/lib/jobs/confirmJob', () => ({
  confirmJobOwnedByRecruiter: jest.fn(),
}));

jest.mock('@/lib/revalidateJobs', () => ({
  revalidateJobPages: jest.fn(),
}));

jest.mock('@/models/Job', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

describe('POST /api/recruiter/jobs/[jobId]/confirm', () => {
  const jobId = '507f1f77bcf86cd799439011';
  const recruiterId = '507f1f77bcf86cd799439012';

  beforeEach(() => {
    jest.clearAllMocks();
    (requireRole as jest.Mock).mockResolvedValue({
      userId: recruiterId,
      role: 'recruiter',
    });
  });

  it('returns 400 with CLOSING_DATE_PASSED when confirmation is blocked', async () => {
    (confirmJobOwnedByRecruiter as jest.Mock).mockResolvedValue({
      ok: false,
      status: 400,
      error: CLOSING_DATE_PASSED_MESSAGE,
      code: CLOSING_DATE_PASSED_CODE,
    });

    const request = new NextRequest(
      `http://localhost/api/recruiter/jobs/${jobId}/confirm`,
      { method: 'POST' },
    );
    const response = await POST(request, {
      params: Promise.resolve({ jobId }),
    });
    const body = await response.json();

    expect(response.status).toBe(400);
    expect(body.error).toBe(CLOSING_DATE_PASSED_MESSAGE);
    expect(body.code).toBe(CLOSING_DATE_PASSED_CODE);
    expect(confirmJobOwnedByRecruiter).toHaveBeenCalledWith({
      jobId,
      recruiterId,
    });
  });
});
