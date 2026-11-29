import connectDB from '@/lib/db';
import TalentSearchAnalytics from '@/models/TalentSearchAnalytics';
import User from '@/models/User';
import CV from '@/models/CV';
import {
  percentDelta,
  resolveAdminPeriod,
  type AdminPeriodKey,
} from '@/lib/adminPeriod';
import {
  ACQUISITION_SOURCE_CATEGORIES,
  type AcquisitionSourceCategory,
} from '@/lib/acquisition';

/** Same role lookup stages as lib/loadCVs directory eligibility. */
const DIRECTORY_ROLE_STAGES = [
  {
    $lookup: {
      from: 'users',
      localField: 'jobSeeker',
      foreignField: '_id',
      as: 'jobSeekerInfo',
      pipeline: [
        { $match: { role: 'job-seeker' } },
        { $project: { _id: 1 } },
        { $limit: 1 },
      ],
    },
  },
  { $match: { jobSeekerInfo: { $ne: [] } } },
];

export interface AdminCandidateKpis {
  /** Published + linked job-seeker (directory-aligned). */
  totalCandidateProfiles: number;
  /** firstSearchableAt in period among directory-eligible profiles. */
  newCandidateProfiles: number;
  /** New User role=job-seeker in period. */
  newCandidateRegistrations: number;
}

export interface AdminRecruiterKpis {
  totalRecruiters: number;
  /** Distinct recruiters with search or profile_view in period. */
  activeRecruiters: number;
  recruitersWhoSearched: number;
  recruitersWhoViewed: number;
}

export interface AcquisitionSourceCount {
  sourceCategory: AcquisitionSourceCategory | 'unknown';
  count: number;
}

/** Registrations by acquisition source, split by role (never combined without labels). */
export interface RegistrationsBySource {
  jobSeekers: AcquisitionSourceCount[];
  recruiters: AcquisitionSourceCount[];
  /** All roles combined — labelled separately from role-specific series. */
  allRolesTotal: AcquisitionSourceCount[];
}

export interface AdminPeriodKpis {
  periodKey: AdminPeriodKey;
  period: { from: string; to: string };
  priorPeriod: { from: string; to: string };
  candidates: AdminCandidateKpis;
  priorCandidates: Pick<
    AdminCandidateKpis,
    'newCandidateProfiles' | 'newCandidateRegistrations'
  >;
  candidateDeltas: {
    newCandidateProfiles: number | null;
    newCandidateRegistrations: number | null;
  };
  recruiters: AdminRecruiterKpis;
  priorRecruiters: Pick<
    AdminRecruiterKpis,
    'activeRecruiters' | 'recruitersWhoSearched' | 'recruitersWhoViewed'
  >;
  recruiterDeltas: {
    activeRecruiters: number | null;
    recruitersWhoSearched: number | null;
    recruitersWhoViewed: number | null;
  };
  registrationsBySource: RegistrationsBySource;
}

async function countDirectoryProfiles(
  extraMatch: Record<string, unknown> = {}
): Promise<number> {
  const rows = await CV.aggregate<{ total: number }>([
    { $match: { published: { $ne: false }, ...extraMatch } },
    ...DIRECTORY_ROLE_STAGES,
    { $count: 'total' },
  ]);
  return rows[0]?.total ?? 0;
}

async function countNewDirectoryProfiles(from: Date, to: Date): Promise<number> {
  return countDirectoryProfiles({
    firstSearchableAt: { $gte: from, $lt: to },
  });
}

async function countJobSeekerRegistrations(from: Date, to: Date): Promise<number> {
  return User.countDocuments({
    role: 'job-seeker',
    createdAt: { $gte: from, $lt: to },
  });
}

async function distinctRecruitersForEvents(
  from: Date,
  to: Date,
  events: string[]
): Promise<number> {
  const ids = await TalentSearchAnalytics.distinct('recruiterId', {
    createdAt: { $gte: from, $lt: to },
    role: 'recruiter',
    event: { $in: events },
  });
  return ids.length;
}

function mapSourceRows(
  rows: Array<{ _id: string | null; count: number }>
): AcquisitionSourceCount[] {
  const allowed = new Set<string>(ACQUISITION_SOURCE_CATEGORIES);
  return rows.map((row) => ({
    sourceCategory: (allowed.has(String(row._id))
      ? row._id
      : 'unknown') as AcquisitionSourceCategory | 'unknown',
    count: row.count,
  }));
}

async function registrationsBySourceForRole(
  from: Date,
  to: Date,
  role: 'job-seeker' | 'recruiter' | null
): Promise<AcquisitionSourceCount[]> {
  const match: Record<string, unknown> = {
    createdAt: { $gte: from, $lt: to },
  };
  if (role) match.role = role;

  const rows = await User.aggregate<{ _id: string | null; count: number }>([
    { $match: match },
    {
      $group: {
        _id: { $ifNull: ['$acquisition.sourceCategory', 'unknown'] },
        count: { $sum: 1 },
      },
    },
    { $sort: { count: -1 } },
  ]);

  return mapSourceRows(rows);
}

async function registrationsBySource(
  from: Date,
  to: Date
): Promise<RegistrationsBySource> {
  const [jobSeekers, recruiters, allRolesTotal] = await Promise.all([
    registrationsBySourceForRole(from, to, 'job-seeker'),
    registrationsBySourceForRole(from, to, 'recruiter'),
    registrationsBySourceForRole(from, to, null),
  ]);
  return { jobSeekers, recruiters, allRolesTotal };
}

/** Pure helper: merge role source counts for tests / labelled totals. */
export function buildRegistrationsBySource(parts: {
  jobSeekers: AcquisitionSourceCount[];
  recruiters: AcquisitionSourceCount[];
  allRolesTotal: AcquisitionSourceCount[];
}): RegistrationsBySource {
  return {
    jobSeekers: parts.jobSeekers,
    recruiters: parts.recruiters,
    allRolesTotal: parts.allRolesTotal,
  };
}

export async function getAdminPeriodKpis(
  periodKey: AdminPeriodKey
): Promise<AdminPeriodKpis> {
  await connectDB();
  const window = resolveAdminPeriod(periodKey);
  const { from, to, priorFrom, priorTo } = window;

  const [
    totalCandidateProfiles,
    newCandidateProfiles,
    priorNewCandidateProfiles,
    newCandidateRegistrations,
    priorNewCandidateRegistrations,
    totalRecruiters,
    recruitersWhoSearched,
    recruitersWhoViewed,
    activeRecruiters,
    priorSearched,
    priorViewed,
    priorActive,
    bySource,
  ] = await Promise.all([
    countDirectoryProfiles(),
    countNewDirectoryProfiles(from, to),
    countNewDirectoryProfiles(priorFrom, priorTo),
    countJobSeekerRegistrations(from, to),
    countJobSeekerRegistrations(priorFrom, priorTo),
    User.countDocuments({ role: 'recruiter' }),
    distinctRecruitersForEvents(from, to, ['talent_search']),
    distinctRecruitersForEvents(from, to, ['talent_profile_view']),
    distinctRecruitersForEvents(from, to, ['talent_search', 'talent_profile_view']),
    distinctRecruitersForEvents(priorFrom, priorTo, ['talent_search']),
    distinctRecruitersForEvents(priorFrom, priorTo, ['talent_profile_view']),
    distinctRecruitersForEvents(priorFrom, priorTo, [
      'talent_search',
      'talent_profile_view',
    ]),
    registrationsBySource(from, to),
  ]);

  return {
    periodKey,
    period: { from: from.toISOString(), to: to.toISOString() },
    priorPeriod: { from: priorFrom.toISOString(), to: priorTo.toISOString() },
    candidates: {
      totalCandidateProfiles,
      newCandidateProfiles,
      newCandidateRegistrations,
    },
    priorCandidates: {
      newCandidateProfiles: priorNewCandidateProfiles,
      newCandidateRegistrations: priorNewCandidateRegistrations,
    },
    candidateDeltas: {
      newCandidateProfiles: percentDelta(
        newCandidateProfiles,
        priorNewCandidateProfiles
      ),
      newCandidateRegistrations: percentDelta(
        newCandidateRegistrations,
        priorNewCandidateRegistrations
      ),
    },
    recruiters: {
      totalRecruiters,
      activeRecruiters,
      recruitersWhoSearched,
      recruitersWhoViewed,
    },
    priorRecruiters: {
      activeRecruiters: priorActive,
      recruitersWhoSearched: priorSearched,
      recruitersWhoViewed: priorViewed,
    },
    recruiterDeltas: {
      activeRecruiters: percentDelta(activeRecruiters, priorActive),
      recruitersWhoSearched: percentDelta(recruitersWhoSearched, priorSearched),
      recruitersWhoViewed: percentDelta(recruitersWhoViewed, priorViewed),
    },
    registrationsBySource: bySource,
  };
}
