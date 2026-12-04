import { Suspense } from 'react';
import JobConfirmContent from './JobConfirmContent';

export default function JobConfirmPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50 flex items-center justify-center">
          <p className="text-gray-600">Loading confirmation…</p>
        </div>
      }
    >
      <JobConfirmContent />
    </Suspense>
  );
}
