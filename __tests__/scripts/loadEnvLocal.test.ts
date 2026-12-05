/**
 * @jest-environment node
 */

describe('loadEnvLocal shell precedence', () => {
  const fs = require('fs') as typeof import('fs');
  const path = require('path') as typeof import('path');
  const os = require('os') as typeof import('os');

  it('does not overwrite existing shell environment variables', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chickenloop-env-'));
    const envPath = path.join(dir, '.env.local');
    fs.writeFileSync(
      envPath,
      [
        'MONGODB_URI=mongodb+srv://file-user:file-pass@file-host/chickenloop_dev',
        'SHELL_ONLY_FROM_FILE=from-file',
        '',
      ].join('\n'),
    );

    const previousUri = process.env.MONGODB_URI;
    const previousShellOnly = process.env.SHELL_ONLY_FROM_FILE;

    process.env.MONGODB_URI =
      'mongodb+srv://shell-user:shell-pass@shell-host/chickenloop_dev';
    delete process.env.SHELL_ONLY_FROM_FILE;

    const cwd = process.cwd();
    process.chdir(dir);
    try {
      jest.isolateModules(() => {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        require('../../scripts/loadEnvLocal');
      });
      expect(process.env.MONGODB_URI).toContain('shell-user');
      expect(process.env.MONGODB_URI).not.toContain('file-user');
      expect(process.env.SHELL_ONLY_FROM_FILE).toBe('from-file');
    } finally {
      process.chdir(cwd);
      if (previousUri === undefined) delete process.env.MONGODB_URI;
      else process.env.MONGODB_URI = previousUri;
      if (previousShellOnly === undefined) delete process.env.SHELL_ONLY_FROM_FILE;
      else process.env.SHELL_ONLY_FROM_FILE = previousShellOnly;
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
