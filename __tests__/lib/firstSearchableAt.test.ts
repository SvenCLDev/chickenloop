import {
  shouldStampFirstSearchableAt,
  stampFirstSearchableAtOnDoc,
} from '@/lib/firstSearchableAt';

describe('firstSearchableAt', () => {
  it('stamps on first publication when unset and published', () => {
    expect(shouldStampFirstSearchableAt(undefined)).toBe(true);
    expect(shouldStampFirstSearchableAt(null)).toBe(true);
    expect(shouldStampFirstSearchableAt(new Date('2025-01-01'))).toBe(false);

    const cv: { firstSearchableAt?: Date; published?: boolean } = {
      published: true,
    };
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(true);
    expect(cv.firstSearchableAt).toBeInstanceOf(Date);
  });

  it('treats published !== false as searchable (undefined published)', () => {
    const cv: { firstSearchableAt?: Date; published?: boolean } = {};
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(true);
    expect(cv.firstSearchableAt).toBeInstanceOf(Date);
  });

  it('does not stamp unpublished profiles', () => {
    const cv: { firstSearchableAt?: Date; published?: boolean } = {
      published: false,
    };
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(false);
    expect(cv.firstSearchableAt).toBeUndefined();
  });

  it('does not overwrite on subsequent edits while published', () => {
    const first = new Date('2026-01-15T00:00:00.000Z');
    const cv: { firstSearchableAt?: Date; published?: boolean } = {
      published: true,
      firstSearchableAt: first,
    };
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(false);
    expect(cv.firstSearchableAt).toBe(first);
  });

  it('does not reset on republication after unpublish', () => {
    const first = new Date('2026-02-01T00:00:00.000Z');
    const cv: { firstSearchableAt?: Date | null; published?: boolean } = {
      published: false,
      firstSearchableAt: first,
    };
    // Unpublish path must not clear
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(false);
    expect(cv.firstSearchableAt).toBe(first);

    // Republication must not overwrite
    cv.published = true;
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(false);
    expect(cv.firstSearchableAt).toBe(first);
  });

  it('supports publication without alert enqueue (helper is path-independent)', () => {
    // Simulates stamping on create/toggle/admin save without calling enqueue.
    const cv: { firstSearchableAt?: Date; published?: boolean } = {
      published: true,
    };
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(true);
    const stamped = cv.firstSearchableAt;
    // A later enqueue calling the same helper must not double-stamp.
    expect(stampFirstSearchableAtOnDoc(cv)).toBe(false);
    expect(cv.firstSearchableAt).toBe(stamped);
  });
});
