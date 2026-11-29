'use client';

import { AuthProvider } from '../contexts/AuthContext';
import { CookieConsentProvider } from '../contexts/CookieConsentContext';
import AcquisitionCapture from './AcquisitionCapture';
import ConsentGatedGoogleAnalytics from './ConsentGatedGoogleAnalytics';
import CookieConsentBanner from './CookieConsentBanner';
import { SessionProvider } from 'next-auth/react';

export default function Providers({ children }: { children: React.ReactNode }) {
  return (
    <SessionProvider refetchOnWindowFocus={false}>
      <AuthProvider>
        <CookieConsentProvider>
          <>
            <AcquisitionCapture />
            <div className="flex-1">{children}</div>
            <CookieConsentBanner />
            <ConsentGatedGoogleAnalytics />
          </>
        </CookieConsentProvider>
      </AuthProvider>
    </SessionProvider>
  );
}

