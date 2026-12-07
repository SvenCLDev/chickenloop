/**
 * @jest-environment node
 *
 * Phase 3C.4.6.4 — real handleReferenceEmailBounce ownership boundaries.
 * Mocks DB/models/notify only; does not mock the handler itself.
 */

jest.mock('@/lib/db', () => ({
  __esModule: true,
  default: jest.fn().mockResolvedValue(undefined),
}));

jest.mock('@/models/ReferenceVerificationToken', () => ({
  __esModule: true,
  default: {
    findOne: jest.fn(),
  },
}));

jest.mock('@/models/CV', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

jest.mock('@/models/User', () => ({
  __esModule: true,
  default: {
    findById: jest.fn(),
  },
}));

jest.mock('@/lib/email/sendReferenceEmailBounced', () => ({
  sendReferenceEmailBounced: jest.fn().mockResolvedValue({ success: true }),
}));

import mongoose from 'mongoose';
import connectDB from '@/lib/db';
import CV from '@/models/CV';
import User from '@/models/User';
import ReferenceVerificationToken from '@/models/ReferenceVerificationToken';
import { sendReferenceEmailBounced } from '@/lib/email/sendReferenceEmailBounced';
import {
  handleReferenceEmailBounce,
  type ReferenceBounceOwnershipStage,
} from '@/lib/talentNetwork/handleReferenceEmailBounce';

/** Mirrors production LostWebhookClaimError without importing the webhook processor. */
class LostWebhookClaimError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LostWebhookClaimError';
  }
}

const ENTRY_ID = 'aaaaaaaaaaaaaaaaaaaaaaaa';
const TOKEN_ID = 'bbbbbbbbbbbbbbbbbbbbbbbb';
const CV_ID = 'cccccccccccccccccccccccc';
const USER_ID = 'dddddddddddddddddddddddd';
const MESSAGE_ID = 're_ref_msg_1';

function ownershipThatFailsAt(failAt: ReferenceBounceOwnershipStage) {
  const seen: ReferenceBounceOwnershipStage[] = [];
  const assertOwnership = jest.fn(async (stage: ReferenceBounceOwnershipStage) => {
    seen.push(stage);
    if (stage === failAt) {
      throw new LostWebhookClaimError(`lost_claim_at_${stage}`);
    }
  });
  return { assertOwnership, seen };
}

function ownershipThatAlwaysSucceeds() {
  const seen: ReferenceBounceOwnershipStage[] = [];
  const assertOwnership = jest.fn(async (stage: ReferenceBounceOwnershipStage) => {
    seen.push(stage);
  });
  return { assertOwnership, seen };
}

function makeTokenDoc(overrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(TOKEN_ID),
    cvId: new mongoose.Types.ObjectId(CV_ID),
    experienceEntryId: ENTRY_ID,
    schoolName: 'Ion Club',
    managerEmail: 'manager@bad-domain.example',
    seasonLabel: 'Summer 2024',
    resendMessageId: MESSAGE_ID,
    bouncedAt: undefined as Date | undefined,
    bounceType: undefined as string | undefined,
    respondedAt: undefined as Date | undefined,
    confirmed: undefined as boolean | undefined,
    expiresAt: new Date('2026-12-01T00:00:00.000Z'),
    save: jest.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

function makeCvDoc(entryOverrides: Record<string, unknown> = {}) {
  return {
    _id: new mongoose.Types.ObjectId(CV_ID),
    jobSeeker: new mongoose.Types.ObjectId(USER_ID),
    fullName: 'Alex Seeker',
    email: 'alex@example.com',
    seasonalExperience: [
      {
        _id: ENTRY_ID,
        schoolName: 'Ion Club',
        role: 'Instructor',
        startMonth: 5,
        startYear: 2024,
        referenceEmail: 'manager@bad-domain.example',
        verificationStatus: 'reference_requested',
        lastReferenceEmailSentAt: new Date('2026-09-01T00:00:00.000Z'),
        seasonTag: 'Summer 2024',
        ...entryOverrides,
      },
    ],
    markModified: jest.fn(),
    save: jest.fn().mockResolvedValue(undefined),
  };
}

function mockJobSeeker(email = 'alex@example.com') {
  (User.findById as jest.Mock).mockReturnValue({
    select: jest.fn().mockReturnValue({
      lean: jest.fn().mockResolvedValue({ name: 'Alex Seeker', email }),
    }),
  });
}

describe('handleReferenceEmailBounce ownership (real handler)', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    (connectDB as jest.Mock).mockResolvedValue(undefined);
    mockJobSeeker();
  });

  it('1: lost claim before token persist — no token/CV save, no notify, error propagates', async () => {
    const token = makeTokenDoc();
    const cv = makeCvDoc();
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership, seen } = ownershipThatFailsAt('before_token_persist');

    await expect(
      handleReferenceEmailBounce(
        { resendMessageId: MESSAGE_ID, bounceType: 'hard' },
        { assertOwnership },
      ),
    ).rejects.toMatchObject({
      name: 'LostWebhookClaimError',
      message: 'lost_claim_at_before_token_persist',
    });

    expect(seen).toEqual(['before_load', 'before_token_persist']);
    expect(token.save).not.toHaveBeenCalled();
    expect(cv.save).not.toHaveBeenCalled();
    expect(sendReferenceEmailBounced).not.toHaveBeenCalled();
    expect(User.findById).not.toHaveBeenCalled();
  });

  it('2: lost claim before CV persist — token saved once, CV not saved, no notify', async () => {
    const token = makeTokenDoc();
    const cv = makeCvDoc();
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership, seen } = ownershipThatFailsAt('before_cv_persist');

    await expect(
      handleReferenceEmailBounce(
        { resendMessageId: MESSAGE_ID, bounceType: 'hard' },
        { assertOwnership },
      ),
    ).rejects.toMatchObject({
      name: 'LostWebhookClaimError',
      message: 'lost_claim_at_before_cv_persist',
    });

    expect(seen).toEqual([
      'before_load',
      'before_token_persist',
      'before_cv_persist',
    ]);
    expect(token.save).toHaveBeenCalledTimes(1);
    expect(cv.save).not.toHaveBeenCalled();
    expect(sendReferenceEmailBounced).not.toHaveBeenCalled();
    expect(User.findById).not.toHaveBeenCalled();
    // Sequential: token save must precede the failing CV ownership stage
    expect(assertOwnership.mock.invocationCallOrder[1]).toBeLessThan(
      (token.save as jest.Mock).mock.invocationCallOrder[0],
    );
    expect((token.save as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      assertOwnership.mock.invocationCallOrder[2],
    );
  });

  it('3: lost claim before notify — token+CV saved once each, notify not sent', async () => {
    const token = makeTokenDoc();
    const cv = makeCvDoc();
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership, seen } = ownershipThatFailsAt('before_notify');

    await expect(
      handleReferenceEmailBounce(
        { resendMessageId: MESSAGE_ID, bounceType: 'hard' },
        { assertOwnership },
      ),
    ).rejects.toMatchObject({
      name: 'LostWebhookClaimError',
      message: 'lost_claim_at_before_notify',
    });

    expect(seen).toEqual([
      'before_load',
      'before_token_persist',
      'before_cv_persist',
      'before_notify',
    ]);
    expect(token.save).toHaveBeenCalledTimes(1);
    expect(cv.save).toHaveBeenCalledTimes(1);
    expect(sendReferenceEmailBounced).not.toHaveBeenCalled();
    expect((cv.save as jest.Mock).mock.invocationCallOrder[0]).toBeLessThan(
      assertOwnership.mock.invocationCallOrder[3],
    );
  });

  it('4: successful reference bounce — saves once each and notifies', async () => {
    const token = makeTokenDoc();
    const cv = makeCvDoc();
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership, seen } = ownershipThatAlwaysSucceeds();

    const result = await handleReferenceEmailBounce(
      { resendMessageId: MESSAGE_ID, bounceType: 'hard' },
      { assertOwnership },
    );

    expect(result).toEqual({ ok: true, outcome: 'updated' });
    expect(seen).toEqual([
      'before_load',
      'before_token_persist',
      'before_cv_persist',
      'before_notify',
    ]);
    expect(ReferenceVerificationToken.findOne).toHaveBeenCalledWith({
      resendMessageId: MESSAGE_ID,
    });
    expect(CV.findById).toHaveBeenCalledWith(token.cvId);
    expect(token.save).toHaveBeenCalledTimes(1);
    expect(cv.save).toHaveBeenCalledTimes(1);
    expect(sendReferenceEmailBounced).toHaveBeenCalledTimes(1);
    expect(sendReferenceEmailBounced).toHaveBeenCalledWith(
      expect.objectContaining({
        jobSeekerEmail: 'alex@example.com',
        schoolName: 'Ion Club',
        managerEmail: 'manager@bad-domain.example',
      }),
    );
    expect(token.bouncedAt).toBeInstanceOf(Date);
    expect(cv.seasonalExperience[0].verificationStatus).toBe(
      'reference_email_bounced',
    );
  });

  it('5: already-bounced noop — no persistence, no notify; load ownership still required', async () => {
    const bouncedAt = new Date('2026-09-10T00:00:00.000Z');
    const token = makeTokenDoc({
      bouncedAt,
      respondedAt: bouncedAt,
      bounceType: 'hard',
    });
    const cv = makeCvDoc({
      verificationStatus: 'reference_email_bounced',
      lastReferenceEmailSentAt: undefined,
    });
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership, seen } = ownershipThatAlwaysSucceeds();

    const result = await handleReferenceEmailBounce(
      { resendMessageId: MESSAGE_ID, bounceType: 'hard' },
      { assertOwnership },
    );

    // Actual contract: applyReferenceEmailBounceToCv returns noop → early return
    // after before_load only; no token/CV persist stages, no notification.
    expect(result).toEqual({ ok: true, outcome: 'noop' });
    expect(seen).toEqual(['before_load']);
    expect(token.save).not.toHaveBeenCalled();
    expect(cv.save).not.toHaveBeenCalled();
    expect(sendReferenceEmailBounced).not.toHaveBeenCalled();
  });

  it('5b: already-bounced with lost claim before_load — error propagates, not success', async () => {
    const bouncedAt = new Date('2026-09-10T00:00:00.000Z');
    const token = makeTokenDoc({
      bouncedAt,
      respondedAt: bouncedAt,
    });
    const cv = makeCvDoc({ verificationStatus: 'reference_email_bounced' });
    (ReferenceVerificationToken.findOne as jest.Mock).mockResolvedValue(token);
    (CV.findById as jest.Mock).mockResolvedValue(cv);

    const { assertOwnership } = ownershipThatFailsAt('before_load');

    await expect(
      handleReferenceEmailBounce(
        { resendMessageId: MESSAGE_ID },
        { assertOwnership },
      ),
    ).rejects.toMatchObject({
      name: 'LostWebhookClaimError',
      message: 'lost_claim_at_before_load',
    });

    expect(ReferenceVerificationToken.findOne).not.toHaveBeenCalled();
    expect(token.save).not.toHaveBeenCalled();
    expect(cv.save).not.toHaveBeenCalled();
    expect(sendReferenceEmailBounced).not.toHaveBeenCalled();
  });
});
