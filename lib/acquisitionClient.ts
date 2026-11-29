'use client';

import {
  normalizeAcquisitionCategory,
  type AcquisitionPayload,
} from '@/lib/acquisition';

export const ACQUISITION_LOCAL_KEY = 'chickenloop_ft_acquisition';
export const ACQUISITION_SESSION_KEY = 'chickenloop_ft_acquisition_session';
const CONSENT_STORAGE_KEY = 'chickenloop_cookie_consent';

function readConsentFlags(): { functional: boolean; analytics: boolean } {
  if (typeof window === 'undefined') {
    return { functional: false, analytics: false };
  }
  try {
    const raw = localStorage.getItem(CONSENT_STORAGE_KEY);
    if (!raw) return { functional: false, analytics: false };
    const parsed = JSON.parse(raw) as {
      functional?: boolean;
      analytics?: boolean;
    };
    return {
      functional: Boolean(parsed.functional),
      analytics: Boolean(parsed.analytics),
    };
  } catch {
    return { functional: false, analytics: false };
  }
}

function canUseDurableStore(): boolean {
  const c = readConsentFlags();
  return c.functional || c.analytics;
}

function safeParse(raw: string | null): AcquisitionPayload | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as AcquisitionPayload;
    if (!parsed || typeof parsed !== 'object') return null;
    if (typeof parsed.capturedAt !== 'string') return null;
    return parsed;
  } catch {
    return null;
  }
}

function readFromUrlAndReferrer(): AcquisitionPayload | null {
  if (typeof window === 'undefined') return null;

  const params = new URLSearchParams(window.location.search);
  const utm_source = params.get('utm_source')?.trim() || null;
  const utm_medium = params.get('utm_medium')?.trim() || null;
  const utm_campaign = params.get('utm_campaign')?.trim() || null;
  const utm_term = params.get('utm_term')?.trim() || null;
  const utm_content = params.get('utm_content')?.trim() || null;

  let referrer: string | null = null;
  try {
    if (document.referrer) {
      const refUrl = new URL(document.referrer);
      if (refUrl.origin !== window.location.origin) {
        referrer = document.referrer.slice(0, 200);
      }
    }
  } catch {
    referrer = null;
  }

  const hasEvidence =
    Boolean(utm_source) ||
    Boolean(utm_medium) ||
    Boolean(utm_campaign) ||
    Boolean(utm_term) ||
    Boolean(utm_content) ||
    Boolean(referrer);

  if (!hasEvidence) return null;

  return {
    sourceCategory: normalizeAcquisitionCategory({
      utm_source,
      utm_medium,
      referrer,
    }),
    utm_source,
    utm_medium,
    utm_campaign,
    utm_term,
    utm_content,
    referrer,
    capturedAt: new Date().toISOString(),
  };
}

function writeSession(payload: AcquisitionPayload): void {
  try {
    if (!sessionStorage.getItem(ACQUISITION_SESSION_KEY)) {
      sessionStorage.setItem(ACQUISITION_SESSION_KEY, JSON.stringify(payload));
    }
  } catch {
    // ignore quota / private mode
  }
}

function writeLocal(payload: AcquisitionPayload): void {
  try {
    if (!localStorage.getItem(ACQUISITION_LOCAL_KEY)) {
      localStorage.setItem(ACQUISITION_LOCAL_KEY, JSON.stringify(payload));
    }
  } catch {
    // ignore
  }
}

/**
 * Capture first-touch acquisition from the current URL/referrer.
 * Write-once to sessionStorage always (when evidence exists);
 * durable localStorage only with functional or analytics consent.
 */
export function captureFirstTouchAcquisition(): void {
  if (typeof window === 'undefined') return;

  const existing =
    safeParse(localStorage.getItem(ACQUISITION_LOCAL_KEY)) ||
    safeParse(sessionStorage.getItem(ACQUISITION_SESSION_KEY));

  const fromPage = readFromUrlAndReferrer();
  if (!fromPage && !existing) return;

  const payload = existing || fromPage;
  if (!payload) return;

  writeSession(payload);

  if (canUseDurableStore()) {
    writeLocal(payload);
  }
}

/** Promote session → localStorage once durable consent is granted. */
export function promoteAcquisitionOnConsent(): void {
  if (typeof window === 'undefined') return;
  if (!canUseDurableStore()) return;
  if (localStorage.getItem(ACQUISITION_LOCAL_KEY)) return;
  const session = safeParse(sessionStorage.getItem(ACQUISITION_SESSION_KEY));
  if (session) writeLocal(session);
}

/** Best available first-touch payload for registration / OAuth attach. */
export function getStoredAcquisition(): AcquisitionPayload | null {
  if (typeof window === 'undefined') return null;
  return (
    safeParse(localStorage.getItem(ACQUISITION_LOCAL_KEY)) ||
    safeParse(sessionStorage.getItem(ACQUISITION_SESSION_KEY))
  );
}

export function clearStoredAcquisition(): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.removeItem(ACQUISITION_LOCAL_KEY);
    sessionStorage.removeItem(ACQUISITION_SESSION_KEY);
  } catch {
    // ignore
  }
}

/** Attach first-touch to the authenticated user if not already set. */
export async function attachAcquisitionToCurrentUser(): Promise<void> {
  const payload = getStoredAcquisition();
  if (!payload) return;

  try {
    const res = await fetch('/api/auth/acquisition', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      credentials: 'include',
      body: JSON.stringify(payload),
    });
    if (res.ok || res.status === 204 || res.status === 409) {
      clearStoredAcquisition();
    }
  } catch {
    // non-blocking
  }
}
