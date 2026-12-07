'use client';

import Link from 'next/link';
import { getJobUrl } from '@/lib/jobSlug';
import { getEmploymentTypeLabel } from '@/lib/employmentTypes';

export type FavouriteJobRow = {
  _id: string;
  title: string;
  company?: string;
  city?: string;
  country?: string;
  salary?: string;
  type: string;
  createdAt: string;
  softExpired?: boolean;
  acceptingApplications?: boolean;
};

type FavouriteJobsTableProps = {
  jobs: FavouriteJobRow[];
  onRemove: (jobId: string) => void;
  labels: {
    title: string;
    company: string;
    location: string;
    type: string;
    salary: string;
    posted: string;
    actions: string;
    expired: string;
    remove: string;
    emptyTitle: string;
    emptyHint: string;
  };
};

/**
 * Job-seeker favourites table.
 * Uses server-derived softExpired / acceptingApplications when present (enforce-on).
 */
export default function FavouriteJobsTable({
  jobs,
  onRemove,
  labels,
}: FavouriteJobsTableProps) {
  if (jobs.length === 0) {
    return (
      <div className="bg-white rounded-lg shadow-md p-8 text-center">
        <p className="text-gray-600">{labels.emptyTitle}</p>
        <p className="text-gray-500 text-sm mt-2">{labels.emptyHint}</p>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-lg shadow-md overflow-hidden">
      <div className="overflow-x-auto">
        <table className="min-w-full divide-y divide-gray-200">
          <thead className="bg-gray-50">
            <tr>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.title}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.company}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.location}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.type}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.salary}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.posted}
              </th>
              <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                {labels.actions}
              </th>
            </tr>
          </thead>
          <tbody className="bg-white divide-y divide-gray-200">
            {jobs.map((job) => {
              const isExpired = job.softExpired === true;
              // No Apply CTA in this table (active or expired) — detail link + Remove only.
              const accepting =
                job.acceptingApplications === undefined
                  ? !isExpired
                  : job.acceptingApplications === true;

              return (
                <tr
                  key={job._id}
                  data-testid={`favourite-job-${job._id}`}
                  data-soft-expired={isExpired ? 'true' : 'false'}
                  data-accepting-applications={accepting ? 'true' : 'false'}
                  className={isExpired ? 'bg-gray-50' : undefined}
                >
                  <td className="px-6 py-4 text-sm font-medium text-gray-900">
                    <div className="flex flex-col gap-1 sm:flex-row sm:items-center sm:gap-2">
                      <Link
                        href={getJobUrl(job)}
                        className={
                          isExpired
                            ? 'text-gray-700 hover:text-gray-900 hover:underline'
                            : 'text-blue-600 hover:text-blue-900 hover:underline'
                        }
                        data-testid={`favourite-detail-link-${job._id}`}
                      >
                        {job.title}
                      </Link>
                      {isExpired && (
                        <span
                          className="inline-flex w-fit px-2 py-0.5 text-xs font-semibold rounded bg-gray-200 text-gray-700"
                          data-testid={`favourite-expired-label-${job._id}`}
                        >
                          {labels.expired}
                        </span>
                      )}
                    </div>
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                    {job.company}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                    {job.city}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                    <span
                      className={
                        isExpired
                          ? 'px-2 py-1 text-xs font-semibold rounded-full bg-gray-100 text-gray-600'
                          : 'px-2 py-1 text-xs font-semibold rounded-full bg-green-100 text-green-800'
                      }
                    >
                      {getEmploymentTypeLabel(job.type)}
                    </span>
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                    {job.salary || '-'}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                    {new Date(job.createdAt).toLocaleDateString()}
                  </td>
                  <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                    <button
                      type="button"
                      onClick={() => onRemove(job._id)}
                      className="text-red-600 hover:text-red-900"
                      data-testid={`favourite-remove-${job._id}`}
                    >
                      {labels.remove}
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
    </div>
  );
}
