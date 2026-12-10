/**
 * @jest-environment node
 *
 * Isolated unit tests for SendEmailResult outcome helpers (F1).
 * No MongoDB / Resend.
 */

import {
  isProviderAcceptedSendResult,
  type SendEmailResult,
} from '@/lib/email';

describe('isProviderAcceptedSendResult (F1)', () => {
  it('rejects preference suppress even when success is true', () => {
    const result: SendEmailResult = {
      success: true,
      outcome: 'suppressed',
      code: 'EMAIL_SUPPRESSED',
      error: 'User has disabled application update emails',
    };
    expect(isProviderAcceptedSendResult(result)).toBe(false);
  });

  it('accepts explicit submitted outcome with message id', () => {
    expect(
      isProviderAcceptedSendResult({
        success: true,
        messageId: 're_1',
        outcome: 'submitted',
      }),
    ).toBe(true);
  });

  it('rejects uncertain and failed outcomes', () => {
    expect(
      isProviderAcceptedSendResult({
        success: false,
        code: 'QUOTA_UNCERTAIN',
        outcome: 'uncertain',
      }),
    ).toBe(false);
    expect(
      isProviderAcceptedSendResult({
        success: false,
        outcome: 'failed',
        error: 'nope',
      }),
    ).toBe(false);
  });

  it('legacy success without outcome requires a message id', () => {
    expect(
      isProviderAcceptedSendResult({ success: true, messageId: 're_legacy' }),
    ).toBe(true);
    expect(isProviderAcceptedSendResult({ success: true })).toBe(false);
  });
});
