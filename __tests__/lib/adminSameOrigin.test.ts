/**
 * @jest-environment node
 */

import { NextRequest } from 'next/server';
import { assertAdminSameOrigin } from '@/lib/adminSameOrigin';

function post(url: string, headers: Record<string, string>): NextRequest {
  return new NextRequest(url, { method: 'POST', headers });
}

describe('assertAdminSameOrigin', () => {
  it('accepts HTTPS request with matching HTTPS Origin', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/campaign-send-control/stop', {
          origin: 'https://www.chickenloop.com',
        }),
      ),
    ).not.toThrow();
  });

  it('rejects HTTPS request with HTTP Origin on the same hostname', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/campaign-send-control/stop', {
          origin: 'http://www.chickenloop.com',
          host: 'www.chickenloop.com',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('accepts HTTP request with matching HTTP Origin (local/dev)', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('http://localhost:3000/api/admin/campaign-send-control/stop', {
          origin: 'http://localhost:3000',
        }),
      ),
    ).not.toThrow();
  });

  it('rejects HTTP request with HTTPS Origin on the same hostname', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('http://localhost:3000/api/admin/x', {
          origin: 'https://localhost:3000',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('rejects different hostname', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/x', {
          origin: 'https://evil.example',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('rejects different port', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('http://localhost:3000/api/admin/x', {
          origin: 'http://localhost:3001',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('rejects missing Origin', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/x', {}),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('rejects malformed Origin', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/x', {
          origin: 'not-a-valid-origin',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('rejects cross-site Sec-Fetch-Site', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://www.chickenloop.com/api/admin/x', {
          origin: 'https://www.chickenloop.com',
          'sec-fetch-site': 'cross-site',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('does not accept invalid Origin via spoofed forwarded-protocol/host', () => {
    // NextRequest keeps nextUrl from the request URL; client forwarded headers
    // must not make http Origin acceptable for an https request.
    expect(() =>
      assertAdminSameOrigin(
        post('https://secure.example/api/admin/campaign-send-control/stop', {
          origin: 'http://secure.example',
          host: 'secure.example',
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'secure.example',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');

    expect(() =>
      assertAdminSameOrigin(
        post('https://secure.example/api/admin/campaign-send-control/resume', {
          origin: 'https://attacker.example',
          host: 'attacker.example',
          'x-forwarded-proto': 'https',
          'x-forwarded-host': 'attacker.example',
        }),
      ),
    ).toThrow('INVALID_ORIGIN');
  });

  it('still accepts matching Origin when untrusted forwarded headers disagree', () => {
    expect(() =>
      assertAdminSameOrigin(
        post('https://secure.example/api/admin/x', {
          origin: 'https://secure.example',
          'x-forwarded-proto': 'http',
          'x-forwarded-host': 'attacker.example',
        }),
      ),
    ).not.toThrow();
  });
});
