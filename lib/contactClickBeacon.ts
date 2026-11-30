/**
 * Fire-and-forget contact-click analytics that survives mailto/tel navigation.
 *
 * Auth: same-origin cookies are sent with sendBeacon and with fetch({ credentials: 'include' }).
 * When a legacy Bearer token exists in localStorage, prefer fetch+keepalive so Authorization
 * can be set (sendBeacon cannot set custom headers).
 *
 * Never awaits in a way that blocks opening mailto:/tel:. Callers should not await this.
 */

export function reportContactClickBeacon(
  cvId: string,
  channel: 'email' | 'phone'
): void {
  if (typeof window === 'undefined') return;

  const url = `/api/candidates-list/${encodeURIComponent(cvId)}/contact-click`;
  const body = JSON.stringify({ channel });
  const token =
    typeof localStorage !== 'undefined' ? localStorage.getItem('token') : null;

  try {
    if (token) {
      // Bearer auth requires custom header — sendBeacon cannot set it.
      void fetch(url, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
        credentials: 'include',
        keepalive: true,
      }).catch(() => {
        // Analytics must never affect contact actions
      });
      return;
    }

    // Cookie-session (NextAuth / token cookie): sendBeacon includes same-origin cookies.
    if (typeof navigator !== 'undefined' && typeof navigator.sendBeacon === 'function') {
      const blob = new Blob([body], { type: 'application/json' });
      const queued = navigator.sendBeacon(url, blob);
      if (queued) return;
    }

    void fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body,
      credentials: 'include',
      keepalive: true,
    }).catch(() => {
      // ignore
    });
  } catch {
    // ignore — never block mailto/tel
  }
}
