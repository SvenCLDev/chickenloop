/**
 * @jest-environment node
 */

import { parseCanaryRecipients } from '../../scripts/lib/canaryPreparedCampaignRecipients';

describe('parseCanaryRecipients', () => {
  it('accepts one or two poster ObjectIds', () => {
    expect(
      parseCanaryRecipients('507f1f77bcf86cd799439011'),
    ).toEqual([{ recruiterId: '507f1f77bcf86cd799439011' }]);
    expect(
      parseCanaryRecipients(
        '507f1f77bcf86cd799439011,507f1f77bcf86cd799439012',
      ),
    ).toEqual([
      { recruiterId: '507f1f77bcf86cd799439011' },
      { recruiterId: '507f1f77bcf86cd799439012' },
    ]);
  });

  it('rejects id:email overrides', () => {
    expect(() =>
      parseCanaryRecipients('507f1f77bcf86cd799439011:attacker@example.com'),
    ).toThrow(/no email override/i);
  });

  it('rejects bare email addresses', () => {
    expect(() => parseCanaryRecipients('attacker@example.com')).toThrow(
      /no email override|Invalid poster/i,
    );
  });

  it('does not echo a supplied email address in the thrown error message', () => {
    const leaked = 'attacker@example.com';
    expect(() =>
      parseCanaryRecipients(`507f1f77bcf86cd799439011:${leaked}`),
    ).toThrow();
    try {
      parseCanaryRecipients(`507f1f77bcf86cd799439011:${leaked}`);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(leaked);
      expect(message).not.toContain('@');
    }
    try {
      parseCanaryRecipients(leaked);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : String(err);
      expect(message).not.toContain(leaked);
    }
  });

  it('rejects invalid ObjectIds', () => {
    expect(() => parseCanaryRecipients('not-valid')).toThrow(/Invalid poster/);
  });
});
