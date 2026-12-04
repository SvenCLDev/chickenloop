'use client';

import { useCallback, useEffect, useState } from 'react';
import { useParams } from 'next/navigation';
import Link from 'next/link';
import Navbar from '@/app/components/Navbar';

type PeekPayload = {
  status: 'valid' | 'used' | 'closing_date_passed';
  jobTitle: string;
  jobId: string;
  closesAt: string | null;
  validThrough: string | null;
  effectiveExpiry: string | null;
  published: boolean;
  alreadyConfirmed: boolean;
  validityDays: number;
  canConfirm: boolean;
  message: string;
};

function formatDate(value: string | null | undefined): string | null {
  if (!value) return null;
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString(undefined, { dateStyle: 'medium' });
}

export default function JobConfirmContent() {
  const params = useParams();
  const token = (params?.token as string) || '';

  const [info, setInfo] = useState<PeekPayload | null>(null);
  const [error, setError] = useState('');
  const [errorCode, setErrorCode] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const [submitting, setSubmitting] = useState(false);
  const [done, setDone] = useState(false);
  const [successMessage, setSuccessMessage] = useState('');

  useEffect(() => {
    if (!token) {
      setError('Invalid confirmation link');
      setLoading(false);
      return;
    }

    let cancelled = false;
    setLoading(true);
    fetch(`/api/jobs/confirm/${encodeURIComponent(token)}`)
      .then(async (res) => {
        const data = await res.json();
        if (cancelled) return;
        if (!res.ok) {
          setError(data.error || 'Invalid confirmation link');
          setErrorCode(data.code || null);
          return;
        }
        setInfo(data);
        if (data.status === 'used' && data.alreadyConfirmed) {
          setDone(true);
          setSuccessMessage(data.message);
        }
      })
      .catch(() => {
        if (!cancelled) setError('Failed to load confirmation link');
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [token]);

  const handleConfirm = useCallback(async () => {
    if (!token || submitting) return;
    setSubmitting(true);
    setError('');
    setErrorCode(null);
    try {
      const res = await fetch(`/api/jobs/confirm/${encodeURIComponent(token)}`, {
        method: 'POST',
      });
      const data = await res.json();
      if (!res.ok) {
        setError(data.error || 'Confirmation failed');
        setErrorCode(data.code || null);
        return;
      }
      setDone(true);
      setSuccessMessage(data.message || 'Job confirmed.');
      setInfo((prev) =>
        prev
          ? {
              ...prev,
              status: 'used',
              alreadyConfirmed: true,
              canConfirm: false,
              validThrough: data.job?.validThrough ?? prev.validThrough,
              effectiveExpiry: data.job?.effectiveExpiry ?? prev.effectiveExpiry,
              published: data.job?.published ?? prev.published,
            }
          : prev,
      );
    } catch {
      setError('Confirmation failed. Please try again.');
    } finally {
      setSubmitting(false);
    }
  }, [token, submitting]);

  const effectiveLabel = formatDate(info?.effectiveExpiry ?? null);
  const closesAtLabel = formatDate(info?.closesAt ?? null);

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
      <Navbar />
      <main className="mx-auto max-w-lg px-4 py-16">
        <div className="rounded-xl bg-white p-8 shadow-md">
          <h1 className="text-2xl font-bold text-gray-900">Confirm job listing</h1>

          {loading ? (
            <p className="mt-4 text-gray-600">Checking your confirmation link…</p>
          ) : error && !info ? (
            <div className="mt-4 space-y-3">
              <p className="text-red-700">{error}</p>
              {errorCode ? (
                <p className="text-sm text-gray-500">Code: {errorCode}</p>
              ) : null}
              <Link href="/recruiter" className="text-blue-600 hover:underline">
                Open recruiter dashboard
              </Link>
            </div>
          ) : info ? (
            <div className="mt-4 space-y-4">
              <div>
                <p className="text-sm text-gray-500">Job</p>
                <p className="text-lg font-semibold text-gray-900">{info.jobTitle}</p>
              </div>

              {effectiveLabel ? (
                <p className="text-sm text-gray-700">
                  Current expiry: <strong>{effectiveLabel}</strong>
                </p>
              ) : (
                <p className="text-sm text-gray-700">
                  This listing has no fixed expiry date yet (legacy listing).
                </p>
              )}

              {closesAtLabel ? (
                <p className="text-sm text-gray-700">
                  Closing date: <strong>{closesAtLabel}</strong>
                </p>
              ) : null}

              <p className="text-sm text-gray-600">{info.message}</p>

              {done || info.status === 'used' ? (
                <div className="rounded-lg border border-green-200 bg-green-50 p-4 text-green-900">
                  <p className="font-medium">{successMessage || info.message}</p>
                  <Link
                    href="/recruiter"
                    className="mt-3 inline-block text-sm text-blue-700 hover:underline"
                  >
                    Back to recruiter dashboard
                  </Link>
                </div>
              ) : info.status === 'closing_date_passed' ? (
                <div className="rounded-lg border border-amber-200 bg-amber-50 p-4 text-amber-900">
                  <p>{info.message}</p>
                  <Link
                    href="/recruiter"
                    className="mt-3 inline-block text-sm text-blue-700 hover:underline"
                  >
                    Update closing date in dashboard
                  </Link>
                </div>
              ) : (
                <div className="space-y-3">
                  <p className="text-sm text-gray-600">
                    Confirmation extends validity by <strong>{info.validityDays} days</strong>{' '}
                    from now. The original posting date does not change.
                  </p>
                  {error ? (
                    <p className="text-sm text-red-700">
                      {error}
                      {errorCode ? ` (${errorCode})` : ''}
                    </p>
                  ) : null}
                  <button
                    type="button"
                    onClick={handleConfirm}
                    disabled={submitting || !info.canConfirm}
                    className="w-full rounded-lg bg-blue-600 px-4 py-3 font-semibold text-white hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-60"
                  >
                    {submitting ? 'Confirming…' : 'Confirm Job'}
                  </button>
                </div>
              )}
            </div>
          ) : null}
        </div>
      </main>
    </div>
  );
}
