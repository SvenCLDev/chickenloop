/**
 * @jest-environment jsdom
 */
import { reportContactClickBeacon } from '@/lib/contactClickBeacon';

describe('reportContactClickBeacon', () => {
  const originalFetch = global.fetch;
  const originalBeacon = navigator.sendBeacon;

  afterEach(() => {
    global.fetch = originalFetch;
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: originalBeacon,
    });
    localStorage.clear();
    jest.restoreAllMocks();
  });

  it('uses fetch keepalive with Authorization when Bearer token is present', () => {
    localStorage.setItem('token', 'test-jwt');
    const fetchMock = jest.fn().mockResolvedValue({ ok: true });
    global.fetch = fetchMock as unknown as typeof fetch;
    const beaconMock = jest.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: beaconMock,
    });

    reportContactClickBeacon('cv123', 'email');

    expect(fetchMock).toHaveBeenCalledWith(
      '/api/candidates-list/cv123/contact-click',
      expect.objectContaining({
        method: 'POST',
        keepalive: true,
        credentials: 'include',
        headers: expect.objectContaining({
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-jwt',
        }),
        body: JSON.stringify({ channel: 'email' }),
      })
    );
    expect(beaconMock).not.toHaveBeenCalled();
  });

  it('uses sendBeacon with application/json when no Bearer token', () => {
    const fetchMock = jest.fn();
    global.fetch = fetchMock as unknown as typeof fetch;
    const beaconMock = jest.fn().mockReturnValue(true);
    Object.defineProperty(navigator, 'sendBeacon', {
      configurable: true,
      value: beaconMock,
    });

    reportContactClickBeacon('cv456', 'phone');

    expect(beaconMock).toHaveBeenCalled();
    const [url, blob] = beaconMock.mock.calls[0];
    expect(url).toBe('/api/candidates-list/cv456/contact-click');
    expect(blob).toBeInstanceOf(Blob);
    expect((blob as Blob).type).toBe('application/json');
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
