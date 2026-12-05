/**
 * Load .env.local into process.env when this module is imported.
 * Existing shell environment variables are never overwritten.
 * Use as the first import in scripts that need Mongo URIs before importing lib/db.
 */
import * as fs from 'fs';
import * as path from 'path';

export function loadEnvLocal(envFileName = '.env.local'): void {
  try {
    const envPath = path.resolve(process.cwd(), envFileName);
    if (!fs.existsSync(envPath)) {
      return;
    }
    const content = fs.readFileSync(envPath, 'utf-8');
    content.split('\n').forEach((line) => {
      const match = line.match(/^([^=]+)=(.*)$/);
      if (!match) return;
      const key = match[1].trim();
      if (!key || key.startsWith('#')) return;
      // Shell-provided values take precedence.
      if (process.env[key] !== undefined) return;
      const value = match[2].trim().replace(/^['"]|['"]$/g, '');
      process.env[key] = value;
    });
  } catch {
    // ignore
  }
}

loadEnvLocal();
