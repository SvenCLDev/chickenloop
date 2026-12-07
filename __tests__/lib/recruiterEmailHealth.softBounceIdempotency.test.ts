/**
 * @jest-environment node
 */
import { recordSoftBounce } from '@/lib/email/recruiterEmailHealth';
import RecruiterEmailHealth from '@/models/RecruiterEmailHealth';
import ResendWebhookEffectDedup from '@/models/ResendWebhookEffectDedup';

jest.mock('@/models/RecruiterEmailHealth', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
    findOneAndUpdate: jest.fn(),
  },
  normalizeRecruiterEmail: (e: string) => e.trim().toLowerCase(),
  isRecruiterEmailSuppressedForCampaign: jest.fn(),
}));

jest.mock('@/models/ResendWebhookEffectDedup', () => ({
  __esModule: true,
  softBounceEffectKey: (id: string) => `soft_bounce:${id}`,
  default: {
    create: jest.fn(),
  },
}));

const mockedHealth = RecruiterEmailHealth as unknown as {
  findOne: jest.Mock;
  findOneAndUpdate: jest.Mock;
};
const mockedDedup = ResendWebhookEffectDedup as unknown as {
  create: jest.Mock;
};

describe('recordSoftBounce webhook replay idempotency (H4)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockedHealth.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue(null),
    });
  });

  it('first soft-bounce event increments once after winning dedupe fence', async () => {
    mockedDedup.create.mockResolvedValue({});
    mockedHealth.findOneAndUpdate.mockResolvedValue({
      status: 'soft_bounce',
      consecutiveSoftBounces: 1,
      save: jest.fn(),
    });

    const result = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_2',
      providerMessageId: 're_2',
    });

    expect(result.consecutiveSoftBounces).toBe(1);
    expect(result.applied).toBe(true);
    expect(mockedDedup.create).toHaveBeenCalledWith(
      expect.objectContaining({ key: 'soft_bounce:svix_2', svixId: 'svix_2' }),
    );
    expect(mockedHealth.findOneAndUpdate).toHaveBeenCalledTimes(1);
  });

  it('replaying the same event ID does not increment', async () => {
    mockedDedup.create.mockRejectedValue({ code: 11000 });
    mockedHealth.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        status: 'soft_bounce',
        consecutiveSoftBounces: 2,
      }),
    });

    const result = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_1',
      providerMessageId: 're_1',
    });

    expect(result.consecutiveSoftBounces).toBe(2);
    expect(result.applied).toBe(false);
    expect(mockedHealth.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('concurrent same-event: duplicate fence key skips increment', async () => {
    mockedDedup.create.mockRejectedValue({ code: 11000 });
    mockedHealth.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        status: 'soft_bounce',
        consecutiveSoftBounces: 1,
      }),
    });

    const a = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_same',
    });
    const b = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_same',
    });

    expect(a.consecutiveSoftBounces).toBe(1);
    expect(b.consecutiveSoftBounces).toBe(1);
    expect(mockedHealth.findOneAndUpdate).not.toHaveBeenCalled();
  });

  it('primary update returning null does not trigger a second unguarded $inc', async () => {
    mockedDedup.create.mockResolvedValue({});
    mockedHealth.findOneAndUpdate.mockResolvedValue(null);
    mockedHealth.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        status: 'soft_bounce',
        consecutiveSoftBounces: 0,
      }),
    });

    const result = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_null',
    });

    expect(mockedHealth.findOneAndUpdate).toHaveBeenCalledTimes(1);
    expect(result.applied).toBe(false);
    expect(result.consecutiveSoftBounces).toBe(0);
  });

  it('missing health record is created via upsert after fence', async () => {
    mockedDedup.create.mockResolvedValue({});
    mockedHealth.findOneAndUpdate.mockResolvedValue({
      status: 'soft_bounce',
      consecutiveSoftBounces: 1,
      save: jest.fn(),
    });

    await recordSoftBounce({
      email: 'new@example.com',
      providerEventId: 'svix_new',
    });

    expect(mockedHealth.findOneAndUpdate).toHaveBeenCalledWith(
      { emailNormalized: 'new@example.com' },
      expect.objectContaining({
        $inc: { consecutiveSoftBounces: 1 },
        $setOnInsert: expect.objectContaining({ status: 'soft_bounce' }),
      }),
      expect.objectContaining({ upsert: true, new: true }),
    );
  });

  it('duplicate-key upsert race retries once without unguarded email-only fallback from null', async () => {
    mockedDedup.create.mockResolvedValue({});
    mockedHealth.findOneAndUpdate
      .mockRejectedValueOnce({ code: 11000 })
      .mockResolvedValueOnce({
        status: 'soft_bounce',
        consecutiveSoftBounces: 1,
        save: jest.fn(),
      });

    const result = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_race',
    });

    expect(result.consecutiveSoftBounces).toBe(1);
    expect(mockedHealth.findOneAndUpdate).toHaveBeenCalledTimes(2);
    // Second call is update-by-emailNormalized after fence win (duplicate-key recovery)
    expect(mockedHealth.findOneAndUpdate.mock.calls[1][0]).toEqual({
      emailNormalized: 'r@example.com',
    });
  });

  it('different event IDs each win fence and increment independently', async () => {
    mockedDedup.create.mockResolvedValue({});
    mockedHealth.findOneAndUpdate
      .mockResolvedValueOnce({
        status: 'soft_bounce',
        consecutiveSoftBounces: 1,
        save: jest.fn(),
      })
      .mockResolvedValueOnce({
        status: 'soft_bounce',
        consecutiveSoftBounces: 2,
        save: jest.fn(),
      });

    const a = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_a',
    });
    const b = await recordSoftBounce({
      email: 'r@example.com',
      providerEventId: 'svix_b',
    });

    expect(a.consecutiveSoftBounces).toBe(1);
    expect(b.consecutiveSoftBounces).toBe(2);
    expect(mockedDedup.create).toHaveBeenCalledTimes(2);
  });

  it('webhook requireEventId without providerEventId does not increment', async () => {
    mockedHealth.findOne.mockReturnValue({
      lean: jest.fn().mockResolvedValue({
        status: 'active',
        consecutiveSoftBounces: 0,
      }),
    });

    const result = await recordSoftBounce({
      email: 'r@example.com',
      requireEventId: true,
    });

    expect(result.applied).toBe(false);
    expect(result.consecutiveSoftBounces).toBe(0);
    expect(mockedDedup.create).not.toHaveBeenCalled();
    expect(mockedHealth.findOneAndUpdate).not.toHaveBeenCalled();
  });
});
