/**
 * Phase 3B.4 — Favourites table UI for soft-expired jobs.
 */

/// <reference types="@testing-library/jest-dom" />

import { fireEvent, render, screen } from '@testing-library/react';
import FavouriteJobsTable from '@/app/components/FavouriteJobsTable';

jest.mock('next/link', () => {
  function MockLink({
    href,
    children,
    ...props
  }: {
    href: string;
    children: React.ReactNode;
    [key: string]: unknown;
  }) {
    return (
      <a href={href} {...props}>
        {children}
      </a>
    );
  }
  MockLink.displayName = 'MockLink';
  return MockLink;
});

jest.mock('@/lib/jobSlug', () => ({
  getJobUrl: (job: { _id: string }) => `/en/job/xx/${job._id}`,
}));

jest.mock('@/lib/employmentTypes', () => ({
  getEmploymentTypeLabel: (type: string) => type,
}));

const labels = {
  title: 'Title',
  company: 'Company',
  location: 'Location',
  type: 'Type',
  salary: 'Salary',
  posted: 'Posted',
  actions: 'Actions',
  expired: 'Expired',
  remove: 'Remove',
  emptyTitle: 'No favourites',
  emptyHint: 'Add some',
};

describe('FavouriteJobsTable', () => {
  it('shows Expired label for soft-expired favourites', () => {
    render(
      <FavouriteJobsTable
        jobs={[
          {
            _id: 'exp1',
            title: 'Old Role',
            company: 'Co',
            city: 'Tarifa',
            type: 'full_time',
            createdAt: '2020-01-01T00:00:00.000Z',
            softExpired: true,
            acceptingApplications: false,
          },
        ]}
        onRemove={jest.fn()}
        labels={labels}
      />,
    );

    expect(screen.getByTestId('favourite-expired-label-exp1')).toHaveTextContent(
      'Expired',
    );
    expect(screen.getByTestId('favourite-job-exp1')).toHaveAttribute(
      'data-soft-expired',
      'true',
    );
    expect(screen.getByTestId('favourite-job-exp1')).toHaveAttribute(
      'data-accepting-applications',
      'false',
    );
  });

  it('expired favourite has no application action', () => {
    render(
      <FavouriteJobsTable
        jobs={[
          {
            _id: 'exp1',
            title: 'Old Role',
            type: 'full_time',
            createdAt: '2020-01-01T00:00:00.000Z',
            softExpired: true,
            acceptingApplications: false,
          },
        ]}
        onRemove={jest.fn()}
        labels={labels}
      />,
    );

    expect(screen.queryByRole('link', { name: /apply/i })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /apply/i })).not.toBeInTheDocument();
  });

  it('expired favourite retains detail link and remove action', () => {
    const onRemove = jest.fn();
    render(
      <FavouriteJobsTable
        jobs={[
          {
            _id: 'exp1',
            title: 'Old Role',
            type: 'full_time',
            createdAt: '2020-01-01T00:00:00.000Z',
            softExpired: true,
            acceptingApplications: false,
          },
        ]}
        onRemove={onRemove}
        labels={labels}
      />,
    );

    const detail = screen.getByTestId('favourite-detail-link-exp1');
    expect(detail).toHaveAttribute('href', '/en/job/xx/exp1');
    fireEvent.click(screen.getByTestId('favourite-remove-exp1'));
    expect(onRemove).toHaveBeenCalledWith('exp1');
  });

  it('active favourite retains existing actions and has no expired label', () => {
    render(
      <FavouriteJobsTable
        jobs={[
          {
            _id: 'act1',
            title: 'Live Role',
            type: 'full_time',
            createdAt: '2026-01-01T00:00:00.000Z',
            softExpired: false,
            acceptingApplications: true,
          },
        ]}
        onRemove={jest.fn()}
        labels={labels}
      />,
    );

    expect(screen.queryByTestId('favourite-expired-label-act1')).not.toBeInTheDocument();
    expect(screen.getByTestId('favourite-detail-link-act1')).toBeInTheDocument();
    expect(screen.getByTestId('favourite-remove-act1')).toBeInTheDocument();
    expect(screen.getByTestId('favourite-job-act1')).toHaveAttribute(
      'data-soft-expired',
      'false',
    );
  });
});
