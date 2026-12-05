/**
 * @jest-environment node
 */

import * as fs from 'fs';
import * as path from 'path';

describe('find-recruiter.ts security', () => {
  it('does not contain a hardcoded test-account password', () => {
    const source = fs.readFileSync(
      path.join(__dirname, '../../scripts/find-recruiter.ts'),
      'utf8',
    );
    expect(source).not.toMatch(/password123/i);
    expect(source).not.toMatch(/PASSWORD\s*=/);
    expect(source).not.toMatch(/bcrypt\.hash\(/);
    expect(source).toMatch(/requireDevMongoUri/);
    expect(source).toMatch(/No recruiter found/);
  });
});
