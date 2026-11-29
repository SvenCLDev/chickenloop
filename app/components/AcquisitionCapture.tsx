'use client';

import { useEffect } from 'react';
import {
  attachAcquisitionToCurrentUser,
  captureFirstTouchAcquisition,
} from '@/lib/acquisitionClient';
import { useAuth } from '@/app/contexts/AuthContext';

/**
 * Captures first-touch UTM/referrer on mount and attaches to the user after OAuth/login
 * when acquisition is still missing on the account (server enforces set-once).
 */
export default function AcquisitionCapture() {
  const { user, loading } = useAuth();

  useEffect(() => {
    captureFirstTouchAcquisition();
  }, []);

  useEffect(() => {
    if (loading || !user) return;
    void attachAcquisitionToCurrentUser();
  }, [user, loading]);

  return null;
}
