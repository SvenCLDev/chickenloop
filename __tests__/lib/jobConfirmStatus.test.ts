import {
  EXPIRING_SOON_DAYS,
  getJobConfirmUiStatus,
  getJobConfirmUiStatusLabel,
  shouldShowConfirmJobButton,
} from '@/lib/jobs/jobConfirmStatus';
import { addDaysUtc } from '@/lib/jobs/jobValidity';

describe('jobConfirmStatus', () => {
  const now = new Date('2026-07-01T12:00:00.000Z');

  it('returns Active for legacy jobs with no expiry', () => {
    expect(getJobConfirmUiStatus({ validThrough: null, closesAt: null }, now)).toBe('active');
    expect(getJobConfirmUiStatusLabel('active')).toBe('Active');
  });

  it('returns Expiring soon within the window', () => {
    const status = getJobConfirmUiStatus(
      { validThrough: addDaysUtc(now, EXPIRING_SOON_DAYS - 1), closesAt: null },
      now,
    );
    expect(status).toBe('expiring_soon');
    expect(shouldShowConfirmJobButton(status)).toBe(true);
  });

  it('returns Confirmation required when validThrough has passed', () => {
    const status = getJobConfirmUiStatus(
      { validThrough: addDaysUtc(now, -1), closesAt: null },
      now,
    );
    expect(status).toBe('confirmation_required');
    expect(shouldShowConfirmJobButton(status)).toBe(true);
  });

  it('returns Closed when closesAt has passed', () => {
    const status = getJobConfirmUiStatus(
      {
        validThrough: addDaysUtc(now, 30),
        closesAt: addDaysUtc(now, -1),
      },
      now,
    );
    expect(status).toBe('closed');
    expect(shouldShowConfirmJobButton(status)).toBe(false);
  });
});
