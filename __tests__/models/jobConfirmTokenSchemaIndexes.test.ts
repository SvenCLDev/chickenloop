/**
 * @jest-environment node
 *
 * Schema-level index declaration checks only — no database connection.
 */
import JobConfirmToken from '@/models/JobConfirmToken';

describe('JobConfirmToken schema indexes', () => {
  const declared = JobConfirmToken.schema.indexes() as Array<
    [Record<string, 1 | -1>, Record<string, unknown>?]
  >;

  function indexesForKey(fieldPattern: Record<string, 1 | -1>) {
    const fields = Object.keys(fieldPattern);
    return declared.filter(([key]) => {
      const keyFields = Object.keys(key);
      return (
        keyFields.length === fields.length &&
        fields.every((f, i) => keyFields[i] === f && key[f] === fieldPattern[f])
      );
    });
  }

  it('declares exactly one { expiresAt: 1 } index and it is TTL expireAfterSeconds: 0', () => {
    const expiresAtIndexes = indexesForKey({ expiresAt: 1 });
    expect(expiresAtIndexes).toHaveLength(1);
    const opts = expiresAtIndexes[0]![1] ?? {};
    expect(opts.expireAfterSeconds).toBe(0);
  });

  it('does not declare an ordinary non-TTL duplicate { expiresAt: 1 } index', () => {
    const expiresAtIndexes = indexesForKey({ expiresAt: 1 });
    const nonTtl = expiresAtIndexes.filter(
      ([, opts]) =>
        opts == null ||
        opts.expireAfterSeconds === undefined ||
        opts.expireAfterSeconds === null,
    );
    expect(nonTtl).toHaveLength(0);
  });

  it('retains the unique tokenHash index', () => {
    const tokenHash = indexesForKey({ tokenHash: 1 });
    // unique:true on the path may appear as schema path unique and/or index entry
    const pathUnique = JobConfirmToken.schema.path('tokenHash')?.options
      ?.unique;
    expect(pathUnique).toBe(true);
    // If mongoose also lists it in indexes(), it must remain unique
    if (tokenHash.length > 0) {
      expect(
        tokenHash.every(([, opts]) => opts?.unique === true || pathUnique === true),
      ).toBe(true);
    }
  });

  it('expiresAt path does not set index: true (TTL is the sole expiresAt index)', () => {
    const expiresPath = JobConfirmToken.schema.path('expiresAt');
    expect(expiresPath?.options?.index).not.toBe(true);
  });
});
