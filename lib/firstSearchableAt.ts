/**
 * Stamp CV.firstSearchableAt exactly once when a profile first becomes searchable.
 * Never clear or overwrite on unpublish, edit, or republication.
 */
export function shouldStampFirstSearchableAt(
  firstSearchableAt: Date | null | undefined
): boolean {
  return !firstSearchableAt;
}

export function stampFirstSearchableAtOnDoc(cv: {
  firstSearchableAt?: Date | null;
  published?: boolean;
}): boolean {
  if (cv.published === false) return false;
  if (!shouldStampFirstSearchableAt(cv.firstSearchableAt)) return false;
  cv.firstSearchableAt = new Date();
  return true;
}
