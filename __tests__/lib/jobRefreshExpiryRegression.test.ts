import * as fs from 'fs';
import * as path from 'path';

/**
 * Regression: Refresh Job must not touch expiry / confirmation fields.
 * Asserts against the route source so a future edit that adds those keys fails CI.
 */
describe('Refresh Job expiry regression', () => {
  const routePath = path.join(
    process.cwd(),
    'app/api/recruiter/jobs/refresh/[jobId]/route.ts',
  );

  it('only $sets sort/talent fields — not datePosted, validThrough, confirmation or expiredAt', () => {
    const source = fs.readFileSync(routePath, 'utf8');
    const setBlock = source.match(/\$set:\s*\{([\s\S]*?)\n\s*\}/);
    expect(setBlock).toBeTruthy();
    const body = setBlock![1];

    expect(body).toMatch(/updatedAt/);
    expect(body).toMatch(/lastRecruiterEditAt/);
    expect(body).toMatch(/lastRefreshedAt/);
    expect(body).toMatch(/talentMatchEmailDueAt/);

    expect(body).not.toMatch(/datePosted/);
    expect(body).not.toMatch(/validThrough/);
    expect(body).not.toMatch(/lastConfirmedAt/);
    expect(body).not.toMatch(/expiredAt/);
    expect(body).not.toMatch(/published/);
    expect(body).not.toMatch(/closesAt/);
  });
});
