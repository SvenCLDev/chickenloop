/**
 * @jest-environment node
 *
 * Isolated admin emergency-stop route tests. No MongoDB / Resend.
 */

const mockRequireRole = jest.fn();
const mockActivate = jest.fn();
const mockClear = jest.fn();
const mockGetState = jest.fn();
const mockAssertSameOrigin = jest.fn();

jest.mock('@/lib/auth', () => ({
  requireRole: (...args: unknown[]) => mockRequireRole(...args),
}));

jest.mock('@/lib/adminSameOrigin', () => ({
  assertAdminSameOrigin: (...args: unknown[]) => mockAssertSameOrigin(...args),
}));

jest.mock('@/lib/email/campaignSendControls', () => ({
  CAMPAIGN_RESUME_CONFIRMATION: 'RESUME_CAMPAIGN_SENDS',
  CAMPAIGN_STOP_NOTE_MAX_LENGTH: 500,
  activateCampaignEmergencyStop: (...args: unknown[]) => mockActivate(...args),
  clearCampaignEmergencyStop: (...args: unknown[]) => mockClear(...args),
  getCampaignEmergencyStopState: (...args: unknown[]) => mockGetState(...args),
}));

import { NextRequest } from 'next/server';
import { GET } from '@/app/api/admin/campaign-send-control/route';
import { POST as POST_STOP } from '@/app/api/admin/campaign-send-control/stop/route';
import { POST as POST_RESUME } from '@/app/api/admin/campaign-send-control/resume/route';

const baseState = {
  key: 'legacy_validity_campaign_global_stop',
  dbStopped: true,
  envStopped: false,
  effectivelyStopped: true,
  resumeBlockedByEnv: false,
  documentExists: true,
  note: 'halt',
  stoppedAt: '2026-12-09T16:00:00.000Z',
  stoppedByUserId: 'admin-1',
  stoppedByEmail: 'admin@example.com',
  clearedAt: null,
  clearedByUserId: null,
  clearedByEmail: null,
  updatedAt: '2026-12-09T16:00:00.000Z',
};

describe('/api/admin/campaign-send-control', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockRequireRole.mockResolvedValue({
      userId: 'admin-1',
      email: 'admin@example.com',
      role: 'admin',
    });
    mockAssertSameOrigin.mockImplementation(() => undefined);
    mockGetState.mockResolvedValue({ ...baseState, dbStopped: false, effectivelyStopped: false });
    mockActivate.mockResolvedValue({
      ok: true,
      alreadyStopped: false,
      state: baseState,
    });
    mockClear.mockResolvedValue({
      ok: true,
      alreadyCleared: false,
      state: { ...baseState, dbStopped: false, effectivelyStopped: false },
    });
  });

  function stopRequest(
    body?: Record<string, unknown>,
    origin = 'http://localhost:3000',
  ): NextRequest {
    return new NextRequest('http://localhost:3000/api/admin/campaign-send-control/stop', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin,
      },
      body: JSON.stringify(body ?? {}),
    });
  }

  function resumeRequest(body: Record<string, unknown>): NextRequest {
    return new NextRequest(
      'http://localhost:3000/api/admin/campaign-send-control/resume',
      {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          origin: 'http://localhost:3000',
        },
        body: JSON.stringify(body),
      },
    );
  }

  it('rejects unauthenticated stop', async () => {
    mockRequireRole.mockRejectedValue(new Error('Unauthorized'));
    const res = await POST_STOP(stopRequest({ note: 'x' }));
    expect(res.status).toBe(401);
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('rejects non-admin stop', async () => {
    mockRequireRole.mockRejectedValue(new Error('Forbidden'));
    const res = await POST_STOP(stopRequest({ note: 'x' }));
    expect(res.status).toBe(403);
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('rejects invalid same-origin on stop', async () => {
    mockAssertSameOrigin.mockImplementation(() => {
      throw new Error('INVALID_ORIGIN');
    });
    const res = await POST_STOP(stopRequest({ note: 'x' }));
    expect(res.status).toBe(403);
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('admin activation succeeds', async () => {
    const res = await POST_STOP(stopRequest({ note: 'halt sends' }));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.success).toBe(true);
    expect(json.alreadyStopped).toBe(false);
    expect(json.state.dbStopped).toBe(true);
    expect(mockActivate).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: { userId: 'admin-1', email: 'admin@example.com' },
        note: 'halt sends',
      }),
    );
    expect(mockRequireRole).toHaveBeenCalledWith(expect.anything(), ['admin']);
  });

  it('rejects unexpected stop body fields', async () => {
    const res = await POST_STOP(stopRequest({ note: 'x', extra: true }));
    expect(res.status).toBe(400);
    expect(mockActivate).not.toHaveBeenCalled();
  });

  it('idempotent repeated activation returns alreadyStopped', async () => {
    mockActivate.mockResolvedValue({
      ok: true,
      alreadyStopped: true,
      state: baseState,
    });
    const res = await POST_STOP(stopRequest({}));
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.alreadyStopped).toBe(true);
  });

  it('GET returns distinguished stop state', async () => {
    mockGetState.mockResolvedValue({
      ...baseState,
      dbStopped: false,
      envStopped: true,
      effectivelyStopped: true,
      resumeBlockedByEnv: true,
    });
    const res = await GET(
      new NextRequest('http://localhost:3000/api/admin/campaign-send-control'),
    );
    expect(res.status).toBe(200);
    const json = await res.json();
    expect(json.dbStopped).toBe(false);
    expect(json.envStopped).toBe(true);
    expect(json.effectivelyStopped).toBe(true);
    expect(json.resumeBlockedByEnv).toBe(true);
  });

  it('resume requires confirm and non-empty note', async () => {
    const missingConfirm = await POST_RESUME(
      resumeRequest({ note: 'ok' }),
    );
    expect(missingConfirm.status).toBe(400);

    const badConfirm = await POST_RESUME(
      resumeRequest({ note: 'ok', confirm: 'YES' }),
    );
    expect(badConfirm.status).toBe(400);

    const emptyNote = await POST_RESUME(
      resumeRequest({ note: '  ', confirm: 'RESUME_CAMPAIGN_SENDS' }),
    );
    expect(emptyNote.status).toBe(400);
    expect(mockClear).not.toHaveBeenCalled();
  });

  it('resume succeeds with confirmation and records actor via helper', async () => {
    const res = await POST_RESUME(
      resumeRequest({
        note: 'incident resolved',
        confirm: 'RESUME_CAMPAIGN_SENDS',
      }),
    );
    expect(res.status).toBe(200);
    expect(mockClear).toHaveBeenCalledWith(
      expect.objectContaining({
        actor: { userId: 'admin-1', email: 'admin@example.com' },
        note: 'incident resolved',
      }),
    );
  });
});
