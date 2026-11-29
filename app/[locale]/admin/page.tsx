'use client';

import { useEffect, useState, Suspense, useRef } from 'react';
import { useAuth } from '@/app/contexts/AuthContext';
import { useRouter, useSearchParams } from 'next/navigation';
import Link from 'next/link';
import Navbar from '@/app/components/Navbar';
import CreateCompanyForRecruiterModal from '@/components/admin/CreateCompanyForRecruiterModal';
import InstagramPostModal from '@/components/admin/InstagramPostModal';
import { adminApi } from '@/lib/api';
import { getJobUrl } from '@/lib/jobSlug';
import type { CarouselSlideConfig } from '@/lib/instagramSlideConfig';

interface Statistics {
  jobSeekers: number;
  recruiters: number;
  jobs: number;
  cvs: number;
  companies: number;
  applications: number;
  careerAdvice: number;
  pendingCertificates: number;
}

type AdminPeriodKey = 'last_7d' | 'last_30d' | 'last_90d' | 'this_month' | 'previous_month';

interface PeriodKpis {
  periodKey: AdminPeriodKey;
  period: { from: string; to: string };
  priorPeriod: { from: string; to: string };
  candidates: {
    totalCandidateProfiles: number;
    newCandidateProfiles: number;
    newCandidateRegistrations: number;
  };
  priorCandidates: {
    newCandidateProfiles: number;
    newCandidateRegistrations: number;
  };
  candidateDeltas: {
    newCandidateProfiles: number | null;
    newCandidateRegistrations: number | null;
  };
  recruiters: {
    totalRecruiters: number;
    activeRecruiters: number;
    recruitersWhoSearched: number;
    recruitersWhoViewed: number;
  };
  priorRecruiters: {
    activeRecruiters: number;
    recruitersWhoSearched: number;
    recruitersWhoViewed: number;
  };
  recruiterDeltas: {
    activeRecruiters: number | null;
    recruitersWhoSearched: number | null;
    recruitersWhoViewed: number | null;
  };
  registrationsBySource: {
    jobSeekers: Array<{ sourceCategory: string; count: number }>;
    recruiters: Array<{ sourceCategory: string; count: number }>;
    allRolesTotal: Array<{ sourceCategory: string; count: number }>;
  };
}

const ADMIN_PERIOD_OPTIONS: { key: AdminPeriodKey; label: string }[] = [
  { key: 'last_7d', label: 'Last 7 days' },
  { key: 'last_30d', label: 'Last 30 days' },
  { key: 'last_90d', label: 'Last 90 days' },
  { key: 'this_month', label: 'This month' },
  { key: 'previous_month', label: 'Previous month' },
];

function formatPeriodDelta(value: number | null): string {
  if (value == null) return 'n/a';
  if (value === 0) return '0%';
  return `${value > 0 ? '+' : ''}${value}%`;
}

type CategoryType = 'job-seekers' | 'recruiters' | 'jobs' | 'cvs' | 'companies' | 'applications' | 'career-advice' | null;

// Helper functions for applications status
function getStatusColor(status: string) {
  switch (status) {
    case 'applied':
      return 'bg-blue-100 text-blue-800';
    case 'viewed':
      return 'bg-purple-100 text-purple-800';
    case 'contacted':
      return 'bg-cyan-100 text-cyan-800';
    case 'interviewing':
      return 'bg-yellow-100 text-yellow-800';
    case 'offered':
      return 'bg-orange-100 text-orange-800';
    case 'hired':
      return 'bg-green-100 text-green-800';
    case 'accepted':
      return 'bg-green-100 text-green-800';
    case 'rejected':
      return 'bg-red-100 text-red-800';
    case 'withdrawn':
      return 'bg-gray-100 text-gray-800';
    default:
      return 'bg-gray-100 text-gray-800';
  }
}

function getStatusLabel(status: string) {
  switch (status) {
    case 'applied':
      return 'Applied';
    case 'viewed':
      return 'Viewed';
    case 'contacted':
      return 'Contacted';
    case 'interviewing':
      return 'Interviewing';
    case 'offered':
      return 'Offered';
    case 'hired':
      return 'Hired';
    case 'accepted':
      return 'Accepted';
    case 'rejected':
      return 'Rejected';
    case 'withdrawn':
      return 'Withdrawn';
    default:
      return status;
  }
}

function shortenId(id: string) {
  return id.length > 8 ? `${id.substring(0, 8)}...` : id;
}

// Helper function to format time ago
function getTimeAgo(date: string | undefined | null): string {
  if (!date) return '—';
  
  const now = new Date();
  const past = new Date(date);
  const diffInSeconds = Math.floor((now.getTime() - past.getTime()) / 1000);

  if (diffInSeconds < 60) {
    return 'Just now';
  }

  const diffInMinutes = Math.floor(diffInSeconds / 60);
  if (diffInMinutes < 60) {
    return `${diffInMinutes} ${diffInMinutes === 1 ? 'minute' : 'minutes'} ago`;
  }

  const diffInHours = Math.floor(diffInMinutes / 60);
  if (diffInHours < 24) {
    return `${diffInHours} ${diffInHours === 1 ? 'hour' : 'hours'} ago`;
  }

  const diffInDays = Math.floor(diffInHours / 24);
  if (diffInDays < 30) {
    return `${diffInDays} ${diffInDays === 1 ? 'day' : 'days'} ago`;
  }

  const diffInMonths = Math.floor(diffInDays / 30);
  if (diffInMonths < 12) {
    return `${diffInMonths} ${diffInMonths === 1 ? 'month' : 'months'} ago`;
  }

  const diffInYears = Math.floor(diffInDays / 365);
  return `${diffInYears} ${diffInYears === 1 ? 'year' : 'years'} ago`;
}

interface User {
  id: string;
  name: string;
  email: string;
  role: string;
  createdAt: string;
  updatedAt?: string;
  lastOnline?: string;
  loginCount?: number;
  jobs?: any[];
  cv?: any;
  companyId?: string | null;
  companyName?: string | null;
  /** True when user.companyId points to a deleted company (orphaned reference) */
  companyRecordMissing?: boolean;
  lastActive?: string | null;
  jobCount?: number;
  blocked?: boolean;
}

interface Job {
  id: string;
  title: string;
  company: string;
  city: string;
  type: string;
  recruiter: any;
  featured?: boolean;
  createdAt: string;
  visitCount?: number;
  likeCount?: number;
  matchCount?: number;
  matchUrl?: string;
  instagramPostId?: string | null;
  instagramPostedAt?: string | null;
  instagramPostCount?: number;
  facebookPostId?: string | null;
}

interface CV {
  id: string;
  jobSeeker: any;
  published: boolean;
  featured?: boolean;
  createdAt: string;
}

interface Company {
  id: string;
  name: string;
  address?: {
    city?: string;
    state?: string;
    country?: string;
  };
  website?: string;
  featured?: boolean;
  owner: any;
  createdAt: string;
}

function AdminDashboard() {
  const { user, loading: authLoading } = useAuth();
  const router = useRouter();
  const [statistics, setStatistics] = useState<Statistics | null>(null);
  const [periodKey, setPeriodKey] = useState<AdminPeriodKey>('last_30d');
  const [periodKpis, setPeriodKpis] = useState<PeriodKpis | null>(null);
  const [loading, setLoading] = useState(true);
  const [selectedCategory, setSelectedCategory] = useState<CategoryType>(null);
  const [tableData, setTableData] = useState<any[]>([]);
  const [tableLoading, setTableLoading] = useState(false);
  const [currentPage, setCurrentPage] = useState(1);
  const [togglingFeatured, setTogglingFeatured] = useState<string | null>(null);
  const [deletingCompany, setDeletingCompany] = useState<string | null>(null);
  const [deletingJob, setDeletingJob] = useState<string | null>(null);
  const [postingToInstagramJobId, setPostingToInstagramJobId] = useState<string | null>(null);
  const [postingToFacebookJobId, setPostingToFacebookJobId] = useState<string | null>(null);
  const [instagramModalJobId, setInstagramModalJobId] = useState<string | null>(null);
  const [deletingJobSeeker, setDeletingJobSeeker] = useState<string | null>(null);
  const [blockingRecruiterId, setBlockingRecruiterId] = useState<string | null>(null);
  const [sortColumn, setSortColumn] = useState<string>('lastActive');
  const [sortDirection, setSortDirection] = useState<'asc' | 'desc'>('desc');
  const [searchQuery, setSearchQuery] = useState<string>('');
  const [debouncedSearchQuery, setDebouncedSearchQuery] = useState<string>('');
  const [emailFilter, setEmailFilter] = useState<string>('');
  const [debouncedEmailFilter, setDebouncedEmailFilter] = useState<string>('');
  const entriesPerPage = 20;
  
  // Applications-specific state
  const [statusFilter, setStatusFilter] = useState<string>('');
  const [companyFilter, setCompanyFilter] = useState<string>('');
  const [jobSeekerFilter, setJobSeekerFilter] = useState<string>('');
  const [applicationsTotalCount, setApplicationsTotalCount] = useState(0);
  const [applicationsTotalPages, setApplicationsTotalPages] = useState(1);
  
  // Track if section query param has been processed
  const sectionProcessedRef = useRef(false);

  const [createCompanyModalRecruiter, setCreateCompanyModalRecruiter] = useState<{
    id: string;
    name: string;
    email: string;
    companyName?: string | null;
  } | null>(null);
  const [adminSuccessToast, setAdminSuccessToast] = useState('');

  useEffect(() => {
    if (!adminSuccessToast) return;
    const timer = setTimeout(() => setAdminSuccessToast(''), 2500);
    return () => clearTimeout(timer);
  }, [adminSuccessToast]);

  useEffect(() => {
    if (!authLoading && !user) {
      router.push('/login');
    } else if (user && user.role !== 'admin') {
      router.push(`/${user.role === 'recruiter' ? 'recruiter' : 'job-seeker'}`);
    }
  }, [user, authLoading, router]);

  const searchParams = useSearchParams();

  useEffect(() => {
    if (user && user.role === 'admin') {
      loadStatistics(periodKey);
      setLoading(false);
    }
  }, [user, periodKey]);

  // Handle section query parameter separately after component mounts
  useEffect(() => {
    if (user && user.role === 'admin' && !loading && statistics && !sectionProcessedRef.current) {
      const section = searchParams.get('section');
      if (section && ['job-seekers', 'recruiters', 'jobs', 'cvs', 'companies', 'applications', 'career-advice'].includes(section)) {
        sectionProcessedRef.current = true;
        setSelectedCategory(section as CategoryType);
        loadCategoryData(section as CategoryType);
      }
    }
  }, [user, searchParams, loading, statistics]);

  // Debounce search query
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearchQuery(searchQuery);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchQuery]);

  // Debounce email filter
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedEmailFilter(emailFilter);
    }, 300);
    return () => clearTimeout(timer);
  }, [emailFilter]);

  // Refetch job-seekers data when sort, search, or email filter changes
  useEffect(() => {
    if (selectedCategory === 'job-seekers') {
      loadCategoryData('job-seekers');
    }
  }, [sortColumn, sortDirection, debouncedSearchQuery, debouncedEmailFilter]);

  // Refetch recruiters data when sort, search, or email filter changes
  useEffect(() => {
    if (selectedCategory === 'recruiters') {
      loadCategoryData('recruiters');
    }
  }, [sortColumn, sortDirection, debouncedSearchQuery, debouncedEmailFilter]);

  // Refetch CVs data when sort or search changes
  useEffect(() => {
    if (selectedCategory === 'cvs') {
      loadCategoryData('cvs');
    }
  }, [sortColumn, sortDirection, debouncedSearchQuery]);

  // Refetch companies data when search or sort changes
  useEffect(() => {
    if (selectedCategory === 'companies') {
      loadCategoryData('companies');
    }
  }, [debouncedSearchQuery, sortColumn, sortDirection]);

  // Refetch jobs data when search or sort changes
  useEffect(() => {
    if (selectedCategory === 'jobs') {
      loadCategoryData('jobs');
    }
  }, [debouncedSearchQuery, sortColumn, sortDirection]);

  // Refetch career advice data when search or sort changes
  useEffect(() => {
    if (selectedCategory === 'career-advice') {
      loadCategoryData('career-advice');
    }
  }, [debouncedSearchQuery, sortColumn, sortDirection]);

  // Refetch applications data when category, filters, sort, or page changes
  useEffect(() => {
    if (selectedCategory === 'applications') {
      loadCategoryData('applications');
    }
  }, [selectedCategory, statusFilter, companyFilter, jobSeekerFilter, sortColumn, sortDirection, currentPage]);

  const loadStatistics = async (period: AdminPeriodKey = periodKey) => {
    try {
      const data = await adminApi.getStatistics({ period });
      setStatistics(data.statistics);
      if (data.periodKpis) {
        setPeriodKpis(data.periodKpis as PeriodKpis);
      }
    } catch (err: any) {
      console.error('Failed to load statistics:', err);
      // Don't show error for statistics, just log it
    }
  };

  const loadCategoryData = async (category: CategoryType) => {
    if (!category) return;
    
    setTableLoading(true);
    setCurrentPage(1);
    
    try {
      let data: any;
      
      switch (category) {
        case 'job-seekers':
          // Map UI column names to API sortBy values
          const sortByMap: Record<string, string> = {
            'name': 'name',
            'email': 'email',
            'lastActive': 'lastActive',
            'loginCount': 'loginCount',
            'hasCV': 'hasCV',
            'availability': 'availability',
            'jobAlerts': 'jobAlerts',
          };
          const apiSortBy = sortByMap[sortColumn] || 'lastActive';
          
          const usersData = await adminApi.getUsers({
            role: 'job-seeker',
            search: debouncedSearchQuery.trim() || undefined,
            email: debouncedEmailFilter.trim() || undefined,
            sortBy: apiSortBy,
            sortOrder: sortDirection,
          });
          data = usersData.users;
          break;
        case 'recruiters':
          // Map UI column names to API sortBy values
          const recruiterSortByMap: Record<string, string> = {
            'name': 'name',
            'email': 'email',
            'companyName': 'companyName',
            'lastActive': 'lastActive',
            'loginCount': 'loginCount',
            'jobCount': 'jobCount',
          };
          const recruiterApiSortBy = recruiterSortByMap[sortColumn] || 'lastActive';
          
          const recruitersData = await adminApi.getUsers({
            role: 'recruiter',
            search: debouncedSearchQuery.trim() || undefined,
            email: debouncedEmailFilter.trim() || undefined,
            sortBy: recruiterApiSortBy,
            sortOrder: sortDirection,
          });
          data = recruitersData.users;
          break;
        case 'jobs':
          // Map UI column names to API sortBy values
          const jobSortByMap: Record<string, string> = {
            'title': 'title',
            'location': 'location',
            'recruiter': 'recruiter',
            'featured': 'featured',
            'created': 'created',
          };
          const jobApiSortBy = jobSortByMap[sortColumn] || 'created';
          
          const jobsData = await adminApi.getJobs({
            search: debouncedSearchQuery.trim() || undefined,
            sortBy: jobApiSortBy,
            sortOrder: sortDirection,
          });
          data = jobsData.jobs || [];
          break;
        case 'cvs':
          // Map UI column names to API sortBy values
          const cvSortByMap: Record<string, string> = {
            'jobSeeker': 'jobSeeker',
            'email': 'email',
            'published': 'published',
            'featured': 'featured',
            'created': 'created',
          };
          const cvApiSortBy = cvSortByMap[sortColumn] || 'created';
          
          const cvsData = await adminApi.getCVs({
            search: debouncedSearchQuery.trim() || undefined,
            sortBy: cvApiSortBy,
            sortOrder: sortDirection,
          });
          data = cvsData.cvs || [];
          break;
        case 'companies':
          // Map UI column names to API sortBy values
          const companySortByMap: Record<string, string> = {
            'name': 'name',
            'featured': 'featured',
            'created': 'created',
          };
          const companyApiSortBy = companySortByMap[sortColumn] || 'created';
          
          const companiesData = await adminApi.getCompanies({
            search: debouncedSearchQuery.trim() || undefined,
            sortBy: companyApiSortBy,
            sortOrder: sortDirection,
          });
          data = companiesData.companies || [];
          break;
        case 'applications':
          const applicationsFilters: any = {};
          if (statusFilter) applicationsFilters.status = statusFilter;
          if (companyFilter) applicationsFilters.company = companyFilter;
          if (jobSeekerFilter) applicationsFilters.jobSeeker = jobSeekerFilter;
          applicationsFilters.page = currentPage;
          
          // Map UI sort keys to API sortBy values
          const applicationsSortByMap: Record<string, string> = {
            'jobTitle': 'jobTitle',
            'company': 'company',
            'jobSeeker': 'jobSeeker',
            'status': 'status',
            'applied': 'applied',
            'updated': 'updated',
          };
          const applicationsApiSortBy = applicationsSortByMap[sortColumn] || 'applied';
          applicationsFilters.sortBy = applicationsApiSortBy;
          applicationsFilters.sortOrder = sortDirection;
          
          const applicationsData = await adminApi.getApplications(applicationsFilters);
          data = applicationsData.applications || [];
          setApplicationsTotalCount(applicationsData.totalCount || 0);
          setApplicationsTotalPages(applicationsData.totalPages || 1);
          break;
        case 'career-advice':
          const careerAdviceSortByMap: Record<string, string> = {
            'title': 'title',
            'author': 'author',
            'created': 'created',
            'views': 'views',
          };
          const careerAdviceApiSortBy = careerAdviceSortByMap[sortColumn] || 'created';
          const careerAdviceData = await adminApi.getCareerAdvice({
            search: debouncedSearchQuery.trim() || undefined,
            sortBy: careerAdviceApiSortBy,
            sortOrder: sortDirection,
          });
          data = careerAdviceData.articles || [];
          break;
        default:
          data = [];
      }
      
      setTableData(data);
    } catch (err: any) {
      console.error(`Failed to load ${category}:`, err);
      setTableData([]);
    } finally {
      setTableLoading(false);
    }
  };

  const handleCardClick = (category: CategoryType) => {
    if (selectedCategory === category) {
      // If clicking the same card, close the table
      setSelectedCategory(null);
      setTableData([]);
      setSearchQuery('');
      setEmailFilter('');
      // Reset applications filters
      setStatusFilter('');
      setCompanyFilter('');
      setJobSeekerFilter('');
    } else {
      // Open new category
      setSelectedCategory(category);
      // Reset search query and email filter when switching categories
      setSearchQuery('');
      setEmailFilter('');
      // Reset applications filters when switching away from applications
      if (category !== 'applications') {
        setStatusFilter('');
        setCompanyFilter('');
        setJobSeekerFilter('');
      }
      // Set default sort based on category
      if (category === 'cvs') {
        setSortColumn('created');
        setSortDirection('desc');
      } else if (category === 'job-seekers' || category === 'recruiters') {
        setSortColumn('lastActive');
        setSortDirection('desc');
      } else if (category === 'companies' || category === 'jobs') {
        setSortColumn('created');
        setSortDirection('desc');
      } else if (category === 'applications') {
        setSortColumn('applied');
        setSortDirection('desc');
      } else if (category === 'career-advice') {
        setSortColumn('created');
        setSortDirection('desc');
      }
      setCurrentPage(1); // Reset to page 1 when switching categories
      loadCategoryData(category);
    }
  };

  // Calculate pagination
  // For applications, use server-side pagination; for others, use client-side
  const totalPages = selectedCategory === 'applications' 
    ? applicationsTotalPages 
    : Math.ceil(tableData.length / entriesPerPage);
  const indexOfLastEntry = selectedCategory === 'applications'
    ? Math.min(currentPage * 20, applicationsTotalCount)
    : currentPage * entriesPerPage;
  const indexOfFirstEntry = selectedCategory === 'applications'
    ? applicationsTotalCount > 0 ? ((currentPage - 1) * 20 + 1) : 0
    : indexOfLastEntry - entriesPerPage;
  const currentEntries = selectedCategory === 'applications'
    ? tableData // Applications data is already paginated from server
    : tableData.slice(indexOfFirstEntry, indexOfLastEntry);

  const handleToggleFeatured = async (companyId: string, currentFeatured: boolean) => {
    if (togglingFeatured === companyId) {
      console.log(`[Admin] Already toggling featured for company ${companyId}, ignoring duplicate click`);
      return;
    }
    
    const newFeaturedStatus = !currentFeatured;
    console.log(`[Admin] Toggling featured for company ${companyId} from ${currentFeatured} to ${newFeaturedStatus}`);
    
    setTogglingFeatured(companyId);
    
    // Optimistically update the UI immediately
    setTableData(prevData => prevData.map((c) => 
      c.id === companyId ? { ...c, featured: newFeaturedStatus } : c
    ));
    
    try {
      console.log(`[Admin] Calling API to update company ${companyId} with featured: ${newFeaturedStatus}`);
      const response = await adminApi.updateCompany(companyId, { featured: newFeaturedStatus });
      console.log(`[Admin] API response:`, JSON.stringify(response, null, 2));
      
      // Check if the response contains the updated company with the correct featured status
      if (response && response.company) {
        const updatedFeatured = response.company.featured === true; // Explicitly check for true
        console.log(`[Admin] API returned featured status: ${updatedFeatured}, expected: ${newFeaturedStatus}`);
        
        if (updatedFeatured !== newFeaturedStatus) {
          console.error(`[Admin] Featured status mismatch! API returned ${updatedFeatured} but expected ${newFeaturedStatus}`);
          // Use the API response value if it's different
          setTableData(prevData => prevData.map((c) => 
            c.id === companyId ? { ...c, featured: updatedFeatured } : c
          ));
        } else {
          // Update state with the confirmed value from API
          setTableData(prevData => prevData.map((c) => 
            c.id === companyId ? { ...c, featured: updatedFeatured } : c
          ));
        }
      } else {
        console.warn(`[Admin] API response doesn't contain company data, reloading companies list...`);
        // If response doesn't have company data, reload the list
        if (selectedCategory === 'companies') {
          await loadCategoryData('companies');
        }
      }
      
      console.log(`[Admin] Featured status updated successfully`);
    } catch (err: any) {
      console.error('[Admin] Error updating featured status:', err);
      // Revert optimistic update on error
      setTableData(prevData => prevData.map((c) => 
        c.id === companyId ? { ...c, featured: currentFeatured } : c
      ));
    } finally {
      setTogglingFeatured(null);
    }
  };

  const handleToggleJobFeatured = async (jobId: string, currentFeatured: boolean) => {
    if (togglingFeatured === jobId) {
      console.log(`[Admin] Already toggling featured for job ${jobId}, ignoring duplicate click`);
      return;
    }
    
    const newFeaturedStatus = !currentFeatured;
    
    // Optimistic update
    setTableData(prevData => prevData.map((j) => 
      j.id === jobId ? { ...j, featured: newFeaturedStatus } : j
    ));
    setTogglingFeatured(jobId);
    
    try {
      await adminApi.updateJob(jobId, { featured: newFeaturedStatus });
      console.log(`[Admin] Job ${jobId} featured status updated to ${newFeaturedStatus}`);
      
      // If response doesn't have job data, reload the list
      if (selectedCategory === 'jobs') {
        await loadCategoryData('jobs');
      }
    } catch (err: any) {
      console.error('[Admin] Error updating job featured status:', err);
      // Revert optimistic update on error
      setTableData(prevData => prevData.map((j) => 
        j.id === jobId ? { ...j, featured: currentFeatured } : j
      ));
      alert(`Failed to update featured status: ${err.message || 'Unknown error'}`);
    } finally {
      setTogglingFeatured(null);
    }
  };

  const handleDeleteCompany = async (companyId: string, companyName: string) => {
    if (!confirm(`Are you sure you want to delete "${companyName}"? This action cannot be undone and will also delete all associated jobs.`)) {
      return;
    }

    setDeletingCompany(companyId);
    
    try {
      await adminApi.deleteCompany(companyId);
      // Remove the company from the table
      setTableData(prevData => prevData.filter((c) => c.id !== companyId));
      // Reload statistics to update the count
      await loadStatistics();
    } catch (err: any) {
      console.error('[Admin] Error deleting company:', err);
      alert(`Failed to delete company: ${err.message || 'Unknown error'}`);
    } finally {
      setDeletingCompany(null);
    }
  };

  const handleEditCompany = (companyId: string) => {
    // Navigate to company edit page - for now use admin companies detail/edit
    router.push(`/admin/companies/${companyId}/edit`);
  };

  const handleDeleteJob = async (jobId: string, jobTitle: string) => {
    if (!confirm(`Are you sure you want to delete "${jobTitle}"? This action cannot be undone.`)) {
      return;
    }

    setDeletingJob(jobId);
    
    try {
      await adminApi.deleteJob(jobId);
      // Remove the job from the table
      setTableData(prevData => prevData.filter((j) => j.id !== jobId));
      // Reload statistics to update the count
      await loadStatistics();
    } catch (err: any) {
      console.error('[Admin] Error deleting job:', err);
      alert(`Failed to delete job: ${err.message || 'Unknown error'}`);
    } finally {
      setDeletingJob(null);
    }
  };

  const handleEditJob = (jobId: string) => {
    // Navigate to admin job edit page
    router.push(`/admin/jobs/${jobId}/edit`);
  };

  const handlePostToInstagram = async (
    jobId: string,
    payload: {
      mode?: 'carousel' | 'single';
      slides?: CarouselSlideConfig[];
      pos?: string;
      bg?: string;
      customTags?: string;
      collaborator?: string;
      headline?: string;
      caption?: string;
    }
  ) => {
    setPostingToInstagramJobId(jobId);
    try {
      const res = await fetch(`/api/admin/instagram-post/${jobId}`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          mode: payload.mode ?? 'carousel',
          ...(payload.mode === 'single'
            ? {
                pos: payload.pos ?? 'bl',
                bg: payload.bg ?? 'grey',
                ...(payload.headline?.trim()
                  ? { headline: payload.headline.trim() }
                  : {}),
              }
            : {
                slides: payload.slides,
              }),
          ...(typeof payload.customTags === 'string'
            ? { customTags: payload.customTags }
            : {}),
          ...(payload.collaborator?.trim()
            ? { collaborator: payload.collaborator.trim() }
            : {}),
          ...(typeof payload.caption === 'string' ? { caption: payload.caption } : {}),
        }),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        alert(data?.error || `Failed to post to Instagram (${res.status})`);
        return;
      }
      if (data.success && data.postId) {
        setTableData((prev) =>
          prev.map((entry) =>
            entry.id === jobId
              ? {
                  ...entry,
                  instagramPostId: data.postId,
                  instagramPostedAt: data.postedAt ?? new Date().toISOString(),
                  instagramPostCount:
                    typeof data.postCount === 'number'
                      ? data.postCount
                      : (entry.instagramPostCount ?? 0) + 1,
                }
              : entry
          )
        );
        setInstagramModalJobId(null);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[Admin] Error posting job to Instagram:', err);
      alert(`Failed to post to Instagram: ${msg}`);
    } finally {
      setPostingToInstagramJobId(null);
    }
  };

  const handlePostToFacebook = async (jobId: string) => {
    setPostingToFacebookJobId(jobId);
    try {
      const res = await fetch(`/api/admin/facebook-post/${jobId}`, { method: 'POST' });
      const data = await res.json();
      if (!res.ok) {
        alert(data?.error || `Failed to post to Facebook (${res.status})`);
        return;
      }
      if (data.postId && selectedCategory === 'jobs' && tableData) {
        setTableData(
          tableData.map((row) =>
            row.id === jobId ? { ...row, facebookPostId: data.postId } : row
          )
        );
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.error('[Admin] Error posting job to Facebook:', err);
      alert(`Failed to post to Facebook: ${msg}`);
    } finally {
      setPostingToFacebookJobId(null);
    }
  };

  const handleOpenInstagramModal = (jobId: string) => {
    setInstagramModalJobId(jobId);
  };

  const handleEditUser = (userId: string) => {
    router.push(`/admin/users/${userId}/edit`);
  };

  const handleBlockRecruiter = async (userId: string, email: string) => {
    if (
      !confirm(
        `Block ${email}? They will not be able to log in (email/password or Google).`
      )
    ) {
      return;
    }
    setBlockingRecruiterId(userId);
    try {
      await adminApi.blockEmail(email);
      setTableData((prev) =>
        prev.map((entry) => (entry.id === userId ? { ...entry, blocked: true } : entry))
      );
      setAdminSuccessToast(`Blocked ${email}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      alert(`Failed to block recruiter: ${msg}`);
    } finally {
      setBlockingRecruiterId(null);
    }
  };

  const handleUnblockRecruiter = async (userId: string, email: string) => {
    if (!confirm(`Unblock ${email}? They will be able to log in again.`)) {
      return;
    }
    setBlockingRecruiterId(userId);
    try {
      await adminApi.unblockEmail(email);
      setTableData((prev) =>
        prev.map((entry) => (entry.id === userId ? { ...entry, blocked: false } : entry))
      );
      setAdminSuccessToast(`Unblocked ${email}`);
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      alert(`Failed to unblock recruiter: ${msg}`);
    } finally {
      setBlockingRecruiterId(null);
    }
  };

  const handleDeleteJobSeeker = async (userId: string, name: string, email: string) => {
    if (!confirm(`Are you sure you want to delete the job seeker "${name}" (${email})? This will permanently delete their account, profile, and all applications. This action cannot be undone.`)) {
      return;
    }
    setDeletingJobSeeker(userId);
    try {
      await adminApi.deleteUser(userId);
      setTableData((prev) => prev.filter((e) => e.id !== userId));
      await loadStatistics();
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : 'Unknown error';
      console.error('[Admin] Error deleting job seeker:', err);
      alert(`Failed to delete job seeker: ${msg}`);
    } finally {
      setDeletingJobSeeker(null);
    }
  };

  const handleEditCV = (cvId: string) => {
    // Navigate to admin CV edit page
    router.push(`/admin/profiles/${cvId}/edit`);
  };

  const handleToggleCVFeatured = async (cvId: string, currentFeatured: boolean) => {
    if (togglingFeatured === cvId) {
      console.log(`[Admin] Already toggling featured for CV ${cvId}, ignoring duplicate click`);
      return;
    }
    const newFeaturedStatus = !currentFeatured;
    setTableData((prev) => prev.map((entry) =>
      entry.id === cvId ? { ...entry, featured: newFeaturedStatus } : entry
    ));
    setTogglingFeatured(cvId);
    try {
      await adminApi.updateCV(cvId, { featured: newFeaturedStatus });
      if (selectedCategory === 'cvs') {
        await loadCategoryData('cvs');
      }
    } catch (err: any) {
      console.error('[Admin] Error updating CV featured status:', err);
      setTableData((prev) => prev.map((entry) =>
        entry.id === cvId ? { ...entry, featured: currentFeatured } : entry
      ));
      alert(`Failed to update featured status: ${err.message || 'Unknown error'}`);
    } finally {
      setTogglingFeatured(null);
    }
  };

  const handleEditCareerAdvice = (articleId: string) => {
    // Navigate to admin career advice edit page
    router.push(`/admin/career-advice/${articleId}/edit`);
  };

  const handleSort = (column: string) => {
    if (sortColumn === column) {
      // Toggle direction if clicking the same column
      setSortDirection(sortDirection === 'asc' ? 'desc' : 'asc');
    } else {
      // New column: reset to ASC
      setSortColumn(column);
      setSortDirection('asc');
    }
  };

  const getSortIndicator = (column: string) => {
    if (sortColumn !== column) {
      return null; // No indicator for inactive columns
    }
    return sortDirection === 'asc' ? '▲' : '▼';
  };

  if (authLoading || loading) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
        <Navbar />
        <div className="flex items-center justify-center h-screen">
          <div className="text-xl">Loading...</div>
        </div>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
      <Navbar />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <div className="mb-8">
          <h1 className="text-4xl font-bold text-gray-900">Admin Dashboard</h1>
        </div>

        {/* Statistics Cards */}
        {statistics && (
          <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 2xl:grid-cols-8 gap-6 mb-8">
            {/* Job Seekers Card */}
            <button
              onClick={() => handleCardClick('job-seekers')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-blue-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'job-seekers' ? 'ring-2 ring-blue-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Job Seekers</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.jobSeekers}</p>
                </div>
                <div className="bg-blue-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-blue-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M12 4.354a4 4 0 110 5.292M15 21H3v-1a6 6 0 0112 0v1zm0 0h6v-1a6 6 0 00-9-5.197M13 7a4 4 0 11-8 0 4 4 0 018 0z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Recruiters Card */}
            <button
              onClick={() => handleCardClick('recruiters')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-green-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'recruiters' ? 'ring-2 ring-green-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Recruiters</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.recruiters}</p>
                </div>
                <div className="bg-green-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-green-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 13.255A23.931 23.931 0 0112 15c-3.183 0-6.22-.62-9-1.745M16 6V4a2 2 0 00-2-2h-4a2 2 0 00-2 2v2m4 6h.01M5 20h14a2 2 0 002-2V8a2 2 0 00-2-2H5a2 2 0 00-2 2v10a2 2 0 002 2z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Jobs Card */}
            <button
              onClick={() => handleCardClick('jobs')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-purple-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'jobs' ? 'ring-2 ring-purple-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Jobs</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.jobs}</p>
                </div>
                <div className="bg-purple-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-purple-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* CVs Card */}
            <button
              onClick={() => handleCardClick('cvs')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-orange-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'cvs' ? 'ring-2 ring-orange-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Profiles</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.cvs}</p>
                </div>
                <div className="bg-orange-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-orange-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Companies Card */}
            <button
              onClick={() => handleCardClick('companies')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-indigo-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'companies' ? 'ring-2 ring-indigo-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Companies</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.companies}</p>
                </div>
                <div className="bg-indigo-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Applications Card */}
            <button
              onClick={() => handleCardClick('applications')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-teal-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'applications' ? 'ring-2 ring-teal-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Applications</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.applications}</p>
                </div>
                <div className="bg-teal-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-teal-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12h6m-6 4h6m2 5H7a2 2 0 01-2-2V5a2 2 0 012-2h5.586a1 1 0 01.707.293l5.414 5.414a1 1 0 01.293.707V19a2 2 0 01-2 2z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Career Advice Card */}
            <button
              onClick={() => handleCardClick('career-advice')}
              className={`bg-white rounded-lg shadow-md p-6 border-l-4 border-pink-500 text-left transition-all hover:shadow-lg cursor-pointer ${
                selectedCategory === 'career-advice' ? 'ring-2 ring-pink-500' : ''
              }`}
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Career Advice</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">{statistics.careerAdvice}</p>
                </div>
                <div className="bg-pink-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-pink-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9.663 17h4.673M12 3v1m6.364 1.636l-.707.707M21 12h-1M4 12H3m3.343-5.657l-.707-.707m2.828 9.9a5 5 0 117.072 0l-.548.547A3.374 3.374 0 0014 18.469V19a2 2 0 11-4 0v-.531c0-.895-.356-1.754-.988-2.386l-.548-.547z" />
                  </svg>
                </div>
              </div>
            </button>

            {/* Certificate Verification */}
            <Link
              href="/admin/verification"
              className="bg-white rounded-lg shadow-md p-6 border-l-4 border-emerald-500 text-left transition-all hover:shadow-lg cursor-pointer block"
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Talent Network</p>
                  <p className="text-3xl font-bold text-gray-900 mt-2">
                    {statistics.pendingCertificates}
                  </p>
                  <p className="text-sm text-gray-500 mt-1">
                    {statistics.pendingCertificates === 1
                      ? 'certification waiting'
                      : 'certifications waiting'}
                  </p>
                </div>
                <div className="bg-emerald-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-emerald-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 12l2 2 4-4m5.618-4.016A11.955 11.955 0 0112 2.944a11.955 11.955 0 01-8.618 3.04A12.02 12.02 0 003 9c0 5.591 3.824 10.29 9 11.622 5.176-1.332 9-6.03 9-11.622 0-1.042-.133-2.052-.382-3.016z" />
                  </svg>
                </div>
              </div>
            </Link>

            {/* Experiments */}
            <Link
              href="/admin/experiments"
              className="bg-white rounded-lg shadow-md p-6 border-l-4 border-amber-500 text-left transition-all hover:shadow-lg cursor-pointer block"
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Experiments</p>
                  <p className="text-lg font-semibold text-gray-900 mt-2">Marketing</p>
                </div>
                <div className="bg-amber-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-amber-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M19.428 15.428a2 2 0 00-1.022-.547l-2.387-.477a6 6 0 00-3.86.517l-.318.158a6 6 0 01-3.86.517L6.05 15.21a2 2 0 00-1.806.547M8 4h8l-1 1v5.172a2 2 0 00.586 1.414l5 5c1.26 1.26.367 3.414-1.415 3.414H4.828c-1.782 0-2.674-2.154-1.414-3.414l5-5A2 2 0 009 10.172V5L8 4z" />
                  </svg>
                </div>
              </div>
            </Link>

            {/* Product Research */}
            <Link
              href="/admin/product-research"
              className="bg-white rounded-lg shadow-md p-6 border-l-4 border-violet-500 text-left transition-all hover:shadow-lg cursor-pointer block"
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Product Research</p>
                  <p className="text-lg font-semibold text-gray-900 mt-2">Surveys</p>
                </div>
                <div className="bg-violet-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-violet-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5H7a2 2 0 00-2 2v12a2 2 0 002 2h10a2 2 0 002-2V7a2 2 0 00-2-2h-2M9 5a2 2 0 002 2h2a2 2 0 002-2M9 5a2 2 0 012-2h2a2 2 0 012 2m-6 9l2 2 4-4" />
                  </svg>
                </div>
              </div>
            </Link>

            {/* Talent search usage */}
            <Link
              href="/admin/talent-usage"
              className="bg-white rounded-lg shadow-md p-6 border-l-4 border-indigo-500 text-left transition-all hover:shadow-lg cursor-pointer block"
            >
              <div className="flex items-center justify-between">
                <div>
                  <p className="text-sm font-medium text-gray-600">Talent Usage</p>
                  <p className="text-lg font-semibold text-gray-900 mt-2">Search intensity</p>
                </div>
                <div className="bg-indigo-100 rounded-full p-3">
                  <svg className="w-8 h-8 text-indigo-600" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                    <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M21 21l-6-6m2-5a7 7 0 11-14 0 7 7 0 0114 0z" />
                  </svg>
                </div>
              </div>
            </Link>
          </div>
        )}

        {/* Period KPIs (UTC) — additive; all-time cards above are unchanged */}
        {periodKpis && (
          <div className="mb-8">
            <div className="flex flex-col sm:flex-row sm:items-center sm:justify-between gap-3 mb-4">
              <div>
                <h2 className="text-xl font-bold text-gray-900">Period KPIs</h2>
                <p className="text-sm text-gray-600 mt-1">
                  UTC boundaries. Active recruiters = unique recruiters with a talent search or
                  profile view in the period (not lastOnline).
                </p>
              </div>
              <div className="inline-flex flex-wrap rounded-md border border-gray-300 bg-white overflow-hidden">
                {ADMIN_PERIOD_OPTIONS.map((option) => (
                  <button
                    key={option.key}
                    type="button"
                    onClick={() => setPeriodKey(option.key)}
                    className={`px-3 py-2 text-sm font-medium ${
                      periodKey === option.key
                        ? 'bg-indigo-600 text-white'
                        : 'text-gray-700 hover:bg-gray-50'
                    }`}
                  >
                    {option.label}
                  </button>
                ))}
              </div>
            </div>
            <p className="text-xs text-gray-500 mb-3">
              {new Date(periodKpis.period.from).toLocaleDateString()} –{' '}
              {new Date(periodKpis.period.to).toLocaleDateString()} (prior:{' '}
              {new Date(periodKpis.priorPeriod.from).toLocaleDateString()} –{' '}
              {new Date(periodKpis.priorPeriod.to).toLocaleDateString()})
            </p>
            <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4 gap-4 mb-4">
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-orange-500">
                <p className="text-sm text-gray-600">Searchable candidate profiles</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.candidates.totalCandidateProfiles}
                </p>
                <p className="text-xs text-gray-500 mt-1">Directory-aligned all-time total</p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-orange-400">
                <p className="text-sm text-gray-600">New published profiles</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.candidates.newCandidateProfiles}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Prior: {periodKpis.priorCandidates.newCandidateProfiles} (
                  {formatPeriodDelta(periodKpis.candidateDeltas.newCandidateProfiles)})
                </p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-blue-500">
                <p className="text-sm text-gray-600">New job-seeker registrations</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.candidates.newCandidateRegistrations}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Prior: {periodKpis.priorCandidates.newCandidateRegistrations} (
                  {formatPeriodDelta(periodKpis.candidateDeltas.newCandidateRegistrations)})
                </p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-green-500">
                <p className="text-sm text-gray-600">Total recruiters</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.recruiters.totalRecruiters}
                </p>
                <p className="text-xs text-gray-500 mt-1">All-time registered</p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-green-600">
                <p className="text-sm text-gray-600">Active recruiters</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.recruiters.activeRecruiters}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Prior: {periodKpis.priorRecruiters.activeRecruiters} (
                  {formatPeriodDelta(periodKpis.recruiterDeltas.activeRecruiters)})
                </p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-indigo-500">
                <p className="text-sm text-gray-600">Recruiters who searched</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.recruiters.recruitersWhoSearched}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Prior: {periodKpis.priorRecruiters.recruitersWhoSearched} (
                  {formatPeriodDelta(periodKpis.recruiterDeltas.recruitersWhoSearched)})
                </p>
              </div>
              <div className="bg-white rounded-lg shadow p-4 border-l-4 border-cyan-500">
                <p className="text-sm text-gray-600">Recruiters who viewed profiles</p>
                <p className="text-2xl font-bold text-gray-900 mt-1">
                  {periodKpis.recruiters.recruitersWhoViewed}
                </p>
                <p className="text-xs text-gray-500 mt-1">
                  Prior: {periodKpis.priorRecruiters.recruitersWhoViewed} (
                  {formatPeriodDelta(periodKpis.recruiterDeltas.recruitersWhoViewed)})
                </p>
              </div>
            </div>
            {(periodKpis.registrationsBySource.jobSeekers.length > 0 ||
              periodKpis.registrationsBySource.recruiters.length > 0 ||
              periodKpis.registrationsBySource.allRolesTotal.length > 0) && (
              <div className="bg-white rounded-lg shadow overflow-hidden">
                <div className="px-4 py-3 border-b border-gray-200">
                  <h3 className="text-sm font-semibold text-gray-900">
                    Registrations by acquisition source (period)
                  </h3>
                </div>
                <div className="grid grid-cols-1 md:grid-cols-3 gap-0 divide-y md:divide-y-0 md:divide-x divide-gray-100">
                  {(
                    [
                      {
                        title: 'Job seekers',
                        rows: periodKpis.registrationsBySource.jobSeekers,
                      },
                      {
                        title: 'Recruiters',
                        rows: periodKpis.registrationsBySource.recruiters,
                      },
                      {
                        title: 'All roles (total)',
                        rows: periodKpis.registrationsBySource.allRolesTotal,
                      },
                    ] as const
                  ).map((section) => (
                    <div key={section.title}>
                      <div className="px-4 py-2 bg-gray-50 border-b border-gray-100">
                        <p className="text-xs font-semibold text-gray-700 uppercase tracking-wide">
                          {section.title}
                        </p>
                      </div>
                      <table className="min-w-full text-sm">
                        <thead className="bg-white">
                          <tr>
                            <th className="px-4 py-2 text-left text-gray-600">Source</th>
                            <th className="px-4 py-2 text-right text-gray-600">Count</th>
                          </tr>
                        </thead>
                        <tbody className="divide-y divide-gray-100">
                          {section.rows.length === 0 ? (
                            <tr>
                              <td
                                colSpan={2}
                                className="px-4 py-2 text-gray-500 text-center"
                              >
                                None
                              </td>
                            </tr>
                          ) : (
                            section.rows.map((row) => (
                              <tr key={`${section.title}-${row.sourceCategory}`}>
                                <td className="px-4 py-2 text-gray-900">
                                  {row.sourceCategory}
                                </td>
                                <td className="px-4 py-2 text-right text-gray-900">
                                  {row.count}
                                </td>
                              </tr>
                            ))
                          )}
                        </tbody>
                      </table>
                    </div>
                  ))}
                </div>
              </div>
            )}
          </div>
        )}

        {/* Data Table */}
        {selectedCategory && (
          <div className="bg-white rounded-lg shadow-md overflow-hidden mt-8">
            <div className="px-6 py-4 border-b border-gray-200 flex flex-col gap-3 sm:flex-row sm:items-start sm:justify-between">
              <div>
                <h2 className="text-2xl font-bold text-gray-900 capitalize">
                  {selectedCategory === 'job-seekers' ? 'Job Seekers' : 
                   selectedCategory === 'recruiters' ? 'Recruiters' :
                   selectedCategory === 'jobs' ? 'Jobs' : 
                   selectedCategory === 'cvs' ? 'Profiles' : 
                   selectedCategory === 'companies' ? 'Companies' :
                   selectedCategory === 'applications' ? 'Applications' :
                   selectedCategory === 'career-advice' ? 'Career Advice' : ''}
                </h2>
                <p className="text-sm text-gray-600 mt-1">
                  {selectedCategory === 'career-advice' ? (
                    'Manage career advice articles and content'
                  ) : selectedCategory === 'applications' ? (
                    applicationsTotalCount > 0 
                      ? `Showing ${indexOfFirstEntry} to ${indexOfLastEntry} of ${applicationsTotalCount} ${applicationsTotalCount === 1 ? 'entry' : 'entries'}`
                      : 'No entries'
                  ) : (
                    `Showing ${indexOfFirstEntry + 1} to ${Math.min(indexOfLastEntry, tableData.length)} of ${tableData.length} entries`
                  )}
                </p>
              </div>
              {selectedCategory === 'jobs' && (
                <Link
                  href="/admin/jobs/new"
                  className="inline-flex items-center justify-center shrink-0 rounded-md bg-purple-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-purple-700 focus:outline-none focus:ring-2 focus:ring-purple-500 focus:ring-offset-2"
                >
                  Create job for recruiter
                </Link>
              )}
              {selectedCategory === 'recruiters' && (
                <Link
                  href="/admin/create-recruiter"
                  className="inline-flex items-center justify-center shrink-0 rounded-md bg-green-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-green-700 focus:outline-none focus:ring-2 focus:ring-green-500 focus:ring-offset-2"
                >
                  Create recruiter
                </Link>
              )}
              {selectedCategory === 'companies' && (
                <Link
                  href="/admin/companies/new"
                  className="inline-flex items-center justify-center shrink-0 rounded-md bg-indigo-600 px-4 py-2 text-sm font-semibold text-white shadow-sm hover:bg-indigo-700 focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:ring-offset-2"
                >
                  Create Company
                </Link>
              )}
            </div>

            {adminSuccessToast && (
              <div className="px-6 pt-4">
                <div className="bg-green-100 border border-green-400 text-green-800 px-4 py-3 rounded">
                  {adminSuccessToast}
                </div>
              </div>
            )}

            {/* Search and email filter inputs for job-seekers */}
            {selectedCategory === 'job-seekers' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search candidates…"
                      className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                    />
                  </div>
                  <div>
                    <input
                      id="email-filter"
                      type="text"
                      value={emailFilter}
                      onChange={(e) => setEmailFilter(e.target.value)}
                      placeholder="Filter by email"
                      className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Search and email filter inputs for recruiters */}
            {selectedCategory === 'recruiters' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
                  <div>
                    <input
                      type="text"
                      value={searchQuery}
                      onChange={(e) => setSearchQuery(e.target.value)}
                      placeholder="Search recruiters…"
                      className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                    />
                  </div>
                  <div>
                    <input
                      id="recruiter-email-filter"
                      type="text"
                      value={emailFilter}
                      onChange={(e) => setEmailFilter(e.target.value)}
                      placeholder="Filter by email"
                      className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                    />
                  </div>
                </div>
              </div>
            )}

            {/* Search input for CVs */}
            {selectedCategory === 'cvs' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search profiles by name or email…"
                    className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                  />
                </div>
              </div>
            )}

            {/* Search input for Companies */}
            {selectedCategory === 'companies' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search companies by name, location, website, or owner…"
                    className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                  />
                </div>
              </div>
            )}

            {/* Search input for Jobs */}
            {selectedCategory === 'jobs' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search jobs by title, location, or recruiter…"
                    className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                  />
                </div>
              </div>
            )}

            {/* Search input for Career Advice */}
            {selectedCategory === 'career-advice' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div>
                  <input
                    type="text"
                    value={searchQuery}
                    onChange={(e) => setSearchQuery(e.target.value)}
                    placeholder="Search articles by title or author…"
                    className="w-full px-4 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 focus:border-transparent text-gray-900"
                  />
                </div>
              </div>
            )}

            {/* Filters for Applications */}
            {selectedCategory === 'applications' && (
              <div className="px-6 py-4 border-b border-gray-200">
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-sm font-semibold text-gray-900">Filters</h3>
                  {(statusFilter || companyFilter || jobSeekerFilter) && (
                    <button
                      onClick={() => {
                        setStatusFilter('');
                        setCompanyFilter('');
                        setJobSeekerFilter('');
                        setCurrentPage(1);
                      }}
                      className="text-sm text-blue-600 hover:text-blue-800 font-medium"
                    >
                      Clear All
                    </button>
                  )}
                </div>
                <div className="grid grid-cols-1 md:grid-cols-2 lg:grid-cols-3 gap-4">
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Status
                    </label>
                    <select
                      value={statusFilter}
                      onChange={(e) => {
                        setStatusFilter(e.target.value);
                        setCurrentPage(1);
                      }}
                      className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900"
                    >
                      <option value="">All Statuses</option>
                      <option value="applied">Applied</option>
                      <option value="viewed">Viewed</option>
                      <option value="contacted">Contacted</option>
                      <option value="interviewing">Interviewing</option>
                      <option value="offered">Offered</option>
                      <option value="hired">Hired</option>
                      <option value="accepted">Accepted</option>
                      <option value="rejected">Rejected</option>
                      <option value="withdrawn">Withdrawn</option>
                    </select>
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Company
                    </label>
                    <input
                      type="text"
                      value={companyFilter}
                      onChange={(e) => setCompanyFilter(e.target.value)}
                      onBlur={() => setCurrentPage(1)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          setCurrentPage(1);
                        }
                      }}
                      placeholder="Search company..."
                      className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900"
                    />
                  </div>
                  <div>
                    <label className="block text-sm font-medium text-gray-700 mb-1">
                      Job Seeker
                    </label>
                    <input
                      type="text"
                      value={jobSeekerFilter}
                      onChange={(e) => setJobSeekerFilter(e.target.value)}
                      onBlur={() => setCurrentPage(1)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          setCurrentPage(1);
                        }
                      }}
                      placeholder="Name or email..."
                      className="w-full px-3 py-2 border border-gray-300 rounded-md focus:outline-none focus:ring-2 focus:ring-blue-500 text-gray-900"
                    />
                  </div>
                </div>
              </div>
            )}

            {tableLoading ? (
              <div className="p-8 text-center">
                <p className="text-gray-600">Loading...</p>
              </div>
            ) : currentEntries.length === 0 ? (
              <div className="p-8 text-center">
                <p className="text-gray-600">No data available</p>
              </div>
            ) : (
              <>
                <div className="overflow-x-auto">
                  <table className="min-w-full divide-y divide-gray-200 table-fixed">
                    <thead className="bg-gray-50">
                      <tr>
                        {selectedCategory === 'job-seekers' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('name')}
                            >
                              <div className="flex items-center gap-1">
                                Name
                                {getSortIndicator('name') && (
                                  <span className="text-gray-400">{getSortIndicator('name')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('email')}
                            >
                              <div className="flex items-center gap-1">
                                Email
                                {getSortIndicator('email') && (
                                  <span className="text-gray-400">{getSortIndicator('email')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('lastActive')}
                            >
                              <div className="flex items-center gap-1">
                                Last active
                                {getSortIndicator('lastActive') && (
                                  <span className="text-gray-400">{getSortIndicator('lastActive')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('loginCount')}
                            >
                              <div className="flex items-center gap-1">
                                Logins
                                {getSortIndicator('loginCount') && (
                                  <span className="text-gray-400">{getSortIndicator('loginCount')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('hasCV')}
                            >
                              <div className="flex items-center gap-1">
                                Has Profile
                                {getSortIndicator('hasCV') && (
                                  <span className="text-gray-400">{getSortIndicator('hasCV')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('availability')}
                            >
                              <div className="flex items-center gap-1">
                                Availability
                                {getSortIndicator('availability') && (
                                  <span className="text-gray-400">{getSortIndicator('availability')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('jobAlerts')}
                            >
                              <div className="flex items-center gap-1">
                                Job Alerts
                                {getSortIndicator('jobAlerts') && (
                                  <span className="text-gray-400">{getSortIndicator('jobAlerts')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
                          </>
                        ) : selectedCategory === 'recruiters' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('name')}
                            >
                              <div className="flex items-center gap-1">
                                Name
                                {getSortIndicator('name') && (
                                  <span className="text-gray-400">{getSortIndicator('name')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('email')}
                            >
                              <div className="flex items-center gap-1">
                                Email
                                {getSortIndicator('email') && (
                                  <span className="text-gray-400">{getSortIndicator('email')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('companyName')}
                            >
                              <div className="flex items-center gap-1">
                                Company
                                {getSortIndicator('companyName') && (
                                  <span className="text-gray-400">{getSortIndicator('companyName')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('lastActive')}
                            >
                              <div className="flex items-center gap-1">
                                Last active
                                {getSortIndicator('lastActive') && (
                                  <span className="text-gray-400">{getSortIndicator('lastActive')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('loginCount')}
                            >
                              <div className="flex items-center gap-1">
                                Logins
                                {getSortIndicator('loginCount') && (
                                  <span className="text-gray-400">{getSortIndicator('loginCount')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('jobCount')}
                            >
                              <div className="flex items-center gap-1">
                                Number of jobs
                                {getSortIndicator('jobCount') && (
                                  <span className="text-gray-400">{getSortIndicator('jobCount')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Company setup
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Block
                            </th>
                          </>
                        ) : selectedCategory === 'jobs' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none w-0"
                              style={{ maxWidth: '400px', width: '30%' }}
                              onClick={() => handleSort('title')}
                            >
                              <div className="flex items-center gap-1">
                                Title
                                {getSortIndicator('title') && (
                                  <span className="text-gray-400">{getSortIndicator('title')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Company
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('recruiter')}
                            >
                              <div className="flex items-center gap-1">
                                Recruiter
                                {getSortIndicator('recruiter') && (
                                  <span className="text-gray-400">{getSortIndicator('recruiter')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('location')}
                            >
                              <div className="flex items-center gap-1">
                                Location
                                {getSortIndicator('location') && (
                                  <span className="text-gray-400">{getSortIndicator('location')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('featured')}
                            >
                              <div className="flex items-center gap-1">
                                Featured
                                {getSortIndicator('featured') && (
                                  <span className="text-gray-400">{getSortIndicator('featured')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Views
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Liked
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Matches
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('created')}
                            >
                              <div className="flex items-center gap-1">
                                Created
                                {getSortIndicator('created') && (
                                  <span className="text-gray-400">{getSortIndicator('created')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Insta Post
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Facebook Post
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider"
                              style={{ width: '160px', minWidth: '160px' }}
                            >
                              Actions
                            </th>
                          </>
                        ) : selectedCategory === 'cvs' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('jobSeeker')}
                            >
                              <div className="flex items-center gap-1">
                                Job Seeker
                                {getSortIndicator('jobSeeker') && (
                                  <span className="text-gray-400">{getSortIndicator('jobSeeker')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('email')}
                            >
                              <div className="flex items-center gap-1">
                                Email
                                {getSortIndicator('email') && (
                                  <span className="text-gray-400">{getSortIndicator('email')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('published')}
                            >
                              <div className="flex items-center gap-1">
                                Published
                                {getSortIndicator('published') && (
                                  <span className="text-gray-400">{getSortIndicator('published')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('featured')}
                            >
                              <div className="flex items-center gap-1">
                                Featured
                                {getSortIndicator('featured') && (
                                  <span className="text-gray-400">{getSortIndicator('featured')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('created')}
                            >
                              <div className="flex items-center gap-1">
                                Created
                                {getSortIndicator('created') && (
                                  <span className="text-gray-400">{getSortIndicator('created')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
                          </>
                        ) : selectedCategory === 'applications' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('jobTitle')}
                            >
                              <div className="flex items-center gap-1">
                                Job Title
                                {getSortIndicator('jobTitle') && (
                                  <span className="text-gray-400">{getSortIndicator('jobTitle')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('company')}
                            >
                              <div className="flex items-center gap-1">
                                Company
                                {getSortIndicator('company') && (
                                  <span className="text-gray-400">{getSortIndicator('company')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('jobSeeker')}
                            >
                              <div className="flex items-center gap-1">
                                Job Seeker
                                {getSortIndicator('jobSeeker') && (
                                  <span className="text-gray-400">{getSortIndicator('jobSeeker')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('status')}
                            >
                              <div className="flex items-center gap-1">
                                Status
                                {getSortIndicator('status') && (
                                  <span className="text-gray-400">{getSortIndicator('status')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('applied')}
                            >
                              <div className="flex items-center gap-1">
                                Date Applied
                                {getSortIndicator('applied') && (
                                  <span className="text-gray-400">{getSortIndicator('applied')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('updated')}
                            >
                              <div className="flex items-center gap-1">
                                Last Updated
                                {getSortIndicator('updated') && (
                                  <span className="text-gray-400">{getSortIndicator('updated')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Actions
                            </th>
                          </>
                        ) : selectedCategory === 'career-advice' ? (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('title')}
                            >
                              <div className="flex items-center gap-1">
                                Title
                                {getSortIndicator('title') && (
                                  <span className="text-gray-400">{getSortIndicator('title')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('author')}
                            >
                              <div className="flex items-center gap-1">
                                Author
                                {getSortIndicator('author') && (
                                  <span className="text-gray-400">{getSortIndicator('author')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('views')}
                            >
                              <div className="flex items-center gap-1">
                                Views
                                {getSortIndicator('views') && (
                                  <span className="text-gray-400">{getSortIndicator('views')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('created')}
                            >
                              <div className="flex items-center gap-1">
                                Created
                                {getSortIndicator('created') && (
                                  <span className="text-gray-400">{getSortIndicator('created')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">
                              Actions
                            </th>
                          </>
                        ) : (
                          <>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('name')}
                            >
                              <div className="flex items-center gap-1">
                                Name
                                {getSortIndicator('name') && (
                                  <span className="text-gray-400">{getSortIndicator('name')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Location</th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('featured')}
                            >
                              <div className="flex items-center gap-1">
                                Featured
                                {getSortIndicator('featured') && (
                                  <span className="text-gray-400">{getSortIndicator('featured')}</span>
                                )}
                              </div>
                            </th>
                            <th 
                              className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider cursor-pointer hover:bg-gray-100 select-none"
                              onClick={() => handleSort('created')}
                            >
                              <div className="flex items-center gap-1">
                                Created
                                {getSortIndicator('created') && (
                                  <span className="text-gray-400">{getSortIndicator('created')}</span>
                                )}
                              </div>
                            </th>
                            <th className="px-6 py-3 text-left text-xs font-medium text-gray-500 uppercase tracking-wider">Actions</th>
                          </>
                        )}
                      </tr>
                    </thead>
                    <tbody className="bg-white divide-y divide-gray-200">
                      {currentEntries.map((entry: any) => (
                        <tr key={entry.id} className="hover:bg-gray-50">
                          {selectedCategory === 'job-seekers' ? (
                            <>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">{entry.name}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{entry.email}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {getTimeAgo(entry.lastOnline || entry.updatedAt)}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.loginCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                {entry.cv ? (
                                  <span className="px-2 py-1 text-xs font-semibold rounded-full bg-green-100 text-green-800">
                                    Yes
                                  </span>
                                ) : (
                                  <span className="px-2 py-1 text-xs font-semibold rounded-full bg-gray-100 text-gray-800">
                                    No
                                  </span>
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.cv?.availability ? (
                                  <span className="capitalize">{entry.cv.availability.replace(/-/g, ' ')}</span>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.jobAlertCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium" style={{ width: '160px', minWidth: '160px' }}>
                                <div className="flex space-x-2">
                                  <button
                                    onClick={() => handleEditUser(entry.id)}
                                    className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                    title="Edit user"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    onClick={() => handleDeleteJobSeeker(entry.id, entry.name, entry.email)}
                                    disabled={deletingJobSeeker === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      deletingJobSeeker === entry.id
                                        ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                                        : 'bg-red-600 text-white hover:bg-red-700'
                                    }`}
                                    title="Delete job seeker (profile and applications)"
                                  >
                                    {deletingJobSeeker === entry.id ? 'Deleting...' : 'Delete'}
                                  </button>
                                </div>
                              </td>
                            </>
                          ) : selectedCategory === 'recruiters' ? (
                            <>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">{entry.name}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{entry.email}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.companyId && !entry.companyRecordMissing ? (
                                  <Link
                                    href={`/companies/${entry.companyId}`}
                                    className="text-blue-600 hover:text-blue-800 hover:underline"
                                    title={
                                      entry.companyName
                                        ? `View company: ${entry.companyName}`
                                        : 'View company'
                                    }
                                  >
                                    {entry.companyName || 'View company'}
                                  </Link>
                                ) : entry.companyRecordMissing ? (
                                  <span
                                    className="text-amber-700"
                                    title="User references a company that no longer exists. Use Create company to fix or clear the stale link."
                                  >
                                    Missing company
                                  </span>
                                ) : (
                                  '—'
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {getTimeAgo(entry.lastActive)}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.loginCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.jobCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <button
                                  type="button"
                                  disabled={Boolean(entry.companyId) && !entry.companyRecordMissing}
                                  onClick={() =>
                                    setCreateCompanyModalRecruiter({
                                      id: entry.id,
                                      name: entry.name,
                                      email: entry.email,
                                      companyName: entry.companyName ?? null,
                                    })
                                  }
                                  className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                    entry.companyId && !entry.companyRecordMissing
                                      ? 'bg-gray-100 text-gray-400 cursor-not-allowed'
                                      : 'bg-amber-600 text-white hover:bg-amber-700'
                                  }`}
                                  title={
                                    entry.companyId && !entry.companyRecordMissing
                                      ? 'Recruiter already has a company'
                                      : entry.companyRecordMissing
                                        ? 'Create a company (stale company link will be cleared)'
                                        : 'Create and link a company'
                                  }
                                >
                                  Create company
                                </button>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                                <button
                                  onClick={() => handleEditUser(entry.id)}
                                  className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                  title="Edit recruiter"
                                >
                                  Edit
                                </button>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-right">
                                {entry.blocked ? (
                                  <button
                                    type="button"
                                    onClick={() => handleUnblockRecruiter(entry.id, entry.email)}
                                    disabled={blockingRecruiterId === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      blockingRecruiterId === entry.id
                                        ? 'bg-gray-200 text-gray-500 cursor-not-allowed'
                                        : 'bg-gray-600 text-white hover:bg-gray-700'
                                    }`}
                                    title="Remove email from blacklist and allow login"
                                  >
                                    {blockingRecruiterId === entry.id ? 'Updating...' : 'Unblock'}
                                  </button>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleBlockRecruiter(entry.id, entry.email)}
                                    disabled={blockingRecruiterId === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      blockingRecruiterId === entry.id
                                        ? 'bg-gray-200 text-gray-500 cursor-not-allowed'
                                        : 'bg-red-600 text-white hover:bg-red-700'
                                    }`}
                                    title="Block this email from logging in"
                                  >
                                    {blockingRecruiterId === entry.id ? 'Blocking...' : 'Block'}
                                  </button>
                                )}
                              </td>
                            </>
                          ) : selectedCategory === 'jobs' ? (
                            <>
                              <td className="px-6 py-4 text-sm font-medium text-gray-900" style={{ maxWidth: '400px' }}>
                                <Link
                                  href={getJobUrl({
                                    _id: entry.id,
                                    title: entry.title,
                                    country: entry.country,
                                  })}
                                  className="text-blue-600 hover:text-blue-800 hover:underline truncate block"
                                  title={`View job: ${entry.title}`}
                                >
                                  {entry.title}
                                </Link>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{entry.companyName ?? '—'}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.recruiter?.name || 'Unknown'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">{entry.city}</td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <button
                                  onClick={() => handleToggleJobFeatured(entry.id, entry.featured || false)}
                                  disabled={togglingFeatured === entry.id}
                                  className={`px-3 py-1 rounded-md text-xs font-medium ${
                                    entry.featured
                                      ? 'bg-green-100 text-green-800 hover:bg-green-200'
                                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                                  } ${togglingFeatured === entry.id ? 'opacity-50 cursor-not-allowed' : ''}`}
                                  title={entry.featured ? 'Click to unfeature' : 'Click to feature'}
                                >
                                  {togglingFeatured === entry.id ? 'Updating...' : (entry.featured ? '⭐ Featured' : 'Not Featured')}
                                </button>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.visitCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.likeCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.matchUrl ? (
                                  <Link
                                    href={entry.matchUrl}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-600 hover:text-blue-800 hover:underline font-medium"
                                    title="View matching talent on /talent"
                                  >
                                    {entry.matchCount ?? 0}
                                  </Link>
                                ) : (
                                  entry.matchCount ?? 0
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {new Date(entry.createdAt).toLocaleDateString()}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                {entry.instagramPostId ? (
                                  <div className="flex flex-col gap-1">
                                    <div className="flex items-center gap-2">
                                      <a
                                        href={`https://instagram.com/p/${entry.instagramPostId}`}
                                        target="_blank"
                                        rel="noopener noreferrer"
                                        className="inline-flex items-center px-2 py-1 text-xs font-semibold rounded-full bg-green-100 text-green-800 hover:bg-green-200"
                                        title={
                                          entry.instagramPostedAt
                                            ? `Last posted ${new Date(entry.instagramPostedAt).toLocaleString()}${
                                                entry.instagramPostCount && entry.instagramPostCount > 1
                                                  ? ` (${entry.instagramPostCount} posts)`
                                                  : ''
                                              }`
                                            : 'View latest Instagram post'
                                        }
                                      >
                                        Posted
                                        {entry.instagramPostCount && entry.instagramPostCount > 1
                                          ? ` ×${entry.instagramPostCount}`
                                          : ''}
                                      </a>
                                      <button
                                        type="button"
                                        onClick={() => handleOpenInstagramModal(entry.id)}
                                        className="px-3 py-1 rounded-md text-xs font-medium transition-colors bg-indigo-600 text-white hover:bg-indigo-700"
                                        title={
                                          entry.instagramPostedAt
                                            ? `Last: ${new Date(entry.instagramPostedAt).toLocaleDateString()} — create a new Instagram post`
                                            : 'Create a new Instagram post'
                                        }
                                      >
                                        Post again
                                      </button>
                                    </div>
                                    {entry.instagramPostedAt && (
                                      <span className="text-xs text-gray-500">
                                        Last: {new Date(entry.instagramPostedAt).toLocaleDateString()}
                                      </span>
                                    )}
                                  </div>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handleOpenInstagramModal(entry.id)}
                                    className="px-3 py-1 rounded-md text-xs font-medium transition-colors bg-indigo-600 text-white hover:bg-indigo-700"
                                    title="Post to Instagram"
                                  >
                                    Post to Instagram
                                  </button>
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                {entry.facebookPostId ? (
                                  <a
                                    href={`https://www.facebook.com/${String(entry.facebookPostId).replace('_', '/posts/')}`}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="inline-flex items-center px-2 py-1 text-xs font-semibold rounded-full bg-green-100 text-green-800 hover:bg-green-200"
                                  >
                                    Posted
                                  </a>
                                ) : (
                                  <button
                                    type="button"
                                    onClick={() => handlePostToFacebook(entry.id)}
                                    disabled={postingToFacebookJobId === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      postingToFacebookJobId === entry.id
                                        ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                                        : 'bg-blue-600 text-white hover:bg-blue-700'
                                    }`}
                                    title="Post to Facebook"
                                  >
                                    {postingToFacebookJobId === entry.id ? 'Posting...' : 'Post to Facebook'}
                                  </button>
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium" style={{ width: '160px', minWidth: '160px' }}>
                                <div className="flex space-x-2">
                                  <button
                                    onClick={() => handleEditJob(entry.id)}
                                    className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                    title="Edit job"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    onClick={() => handleDeleteJob(entry.id, entry.title)}
                                    disabled={deletingJob === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      deletingJob === entry.id
                                        ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                                        : 'bg-red-600 text-white hover:bg-red-700'
                                    }`}
                                    title="Delete job"
                                  >
                                    {deletingJob === entry.id ? 'Deleting...' : 'Delete'}
                                  </button>
                                </div>
                              </td>
                            </>
                          ) : selectedCategory === 'cvs' ? (
                            <>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                                {entry.jobSeeker?.name || 'Unknown'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.jobSeeker?.email || 'N/A'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <span className={`px-2 py-1 text-xs font-semibold rounded-full ${
                                  entry.published ? 'bg-green-100 text-green-800' : 'bg-gray-100 text-gray-800'
                                }`}>
                                  {entry.published ? 'Published' : 'Draft'}
                                </span>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <button
                                  onClick={() => handleToggleCVFeatured(entry.id, entry.featured || false)}
                                  disabled={togglingFeatured === entry.id}
                                  className={`px-3 py-1 rounded-md text-xs font-medium ${
                                    entry.featured
                                      ? 'bg-green-100 text-green-800 hover:bg-green-200'
                                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                                  } ${togglingFeatured === entry.id ? 'opacity-50 cursor-not-allowed' : ''}`}
                                  title={entry.featured ? 'Click to unfeature' : 'Click to feature'}
                                >
                                  {togglingFeatured === entry.id ? 'Updating...' : (entry.featured ? '⭐ Featured' : 'Not Featured')}
                                </button>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {new Date(entry.createdAt).toLocaleDateString()}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                                <button
                                  onClick={() => handleEditCV(entry.id)}
                                  className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                  title="Edit Profile"
                                >
                                  Edit
                                </button>
                              </td>
                            </>
                          ) : selectedCategory === 'companies' ? (
                            <>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                                <Link href={`/companies/${entry.id}`} className="text-blue-600 hover:text-blue-800 hover:underline">
                                  {entry.name}
                                </Link>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.address 
                                  ? `${entry.address.city || ''}${entry.address.city && entry.address.state ? ', ' : ''}${entry.address.state || ''}${entry.address.country ? `, ${entry.address.country}` : ''}`.trim() || 'N/A'
                                  : 'N/A'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <button
                                  onClick={() => handleToggleFeatured(entry.id, entry.featured || false)}
                                  disabled={togglingFeatured === entry.id}
                                  className={`px-3 py-1 rounded-md text-xs font-medium ${
                                    entry.featured
                                      ? 'bg-green-100 text-green-800 hover:bg-green-200'
                                      : 'bg-gray-100 text-gray-600 hover:bg-gray-200'
                                  } ${togglingFeatured === entry.id ? 'opacity-50 cursor-not-allowed' : ''}`}
                                  title={entry.featured ? 'Click to unfeature' : 'Click to feature'}
                                >
                                  {togglingFeatured === entry.id ? 'Updating...' : (entry.featured ? '⭐ Featured' : 'Not Featured')}
                                </button>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {new Date(entry.createdAt).toLocaleDateString()}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                                <div className="flex items-center space-x-2">
                                  <button
                                    onClick={() => handleEditCompany(entry.id)}
                                    className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                    title="Edit company"
                                  >
                                    Edit
                                  </button>
                                  <button
                                    onClick={() => handleDeleteCompany(entry.id, entry.name)}
                                    disabled={deletingCompany === entry.id}
                                    className={`px-3 py-1 rounded-md text-xs font-medium transition-colors ${
                                      deletingCompany === entry.id
                                        ? 'bg-gray-300 text-gray-500 cursor-not-allowed'
                                        : 'bg-red-600 text-white hover:bg-red-700'
                                    }`}
                                    title="Delete company"
                                  >
                                    {deletingCompany === entry.id ? 'Deleting...' : 'Delete'}
                                  </button>
                                </div>
                              </td>
                            </>
                          ) : selectedCategory === 'applications' ? (
                            <>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium text-gray-900">
                                {entry.jobTitle && entry.jobTitle !== 'No job linked' ? (
                                  <Link
                                    href={
                                      entry.jobId
                                        ? getJobUrl({
                                            _id: entry.jobId,
                                            title: entry.jobTitle,
                                            country: entry.jobCountry,
                                          })
                                        : '#'
                                    }
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    className="text-blue-600 hover:text-blue-800 hover:underline"
                                    title={`Open job posting: ${entry.jobTitle}`}
                                  >
                                    {entry.jobTitle}
                                  </Link>
                                ) : (
                                  entry.jobTitle || 'N/A'
                                )}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.company || 'N/A'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                <div className="flex flex-col">
                                  <span className="font-medium text-gray-900">{entry.candidateName || 'Unknown'}</span>
                                  <span className="text-xs text-gray-400">{entry.candidateEmail || ''}</span>
                                </div>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm">
                                <span className={`px-2 py-1 text-xs font-semibold rounded-full ${getStatusColor(entry.status || '')}`}>
                                  {getStatusLabel(entry.status || '')}
                                </span>
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.appliedAt ? new Date(entry.appliedAt).toLocaleDateString('en-US', {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                }) : 'N/A'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.lastActivityAt ? new Date(entry.lastActivityAt).toLocaleDateString('en-US', {
                                  year: 'numeric',
                                  month: 'short',
                                  day: 'numeric',
                                }) : 'N/A'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                                <Link
                                  href={`/dashboard/admin/applications/${entry.id}`}
                                  className="text-blue-600 hover:text-blue-900 hover:underline"
                                >
                                  View
                                </Link>
                              </td>
                            </>
                          ) : selectedCategory === 'career-advice' ? (
                            <>
                              <td className="px-6 py-4 text-sm font-medium text-gray-900">
                                {entry.title || 'Untitled'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.author?.name || 'Unknown'}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {entry.viewCount ?? 0}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm text-gray-500">
                                {new Date(entry.createdAt).toLocaleDateString()}
                              </td>
                              <td className="px-6 py-4 whitespace-nowrap text-sm font-medium">
                                <button
                                  onClick={() => handleEditCareerAdvice(entry.id)}
                                  className="px-3 py-1 bg-blue-600 text-white rounded-md hover:bg-blue-700 transition-colors text-xs font-medium"
                                  title="Edit article"
                                >
                                  Edit
                                </button>
                              </td>
                            </>
                          ) : null}
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>

                {/* Pagination */}
                {totalPages > 1 && (
                  <div className="px-6 py-4 border-t border-gray-200">
                    <div className="flex items-center justify-between">
                      <div className="text-sm text-gray-600">
                        Page {currentPage} of {totalPages}
                      </div>
                      <div className="flex gap-2">
                        <button
                          onClick={() => setCurrentPage(prev => Math.max(prev - 1, 1))}
                          disabled={currentPage === 1}
                          className={`px-4 py-2 rounded-md font-medium transition-colors ${
                            currentPage === 1
                              ? 'bg-gray-200 text-gray-400 cursor-not-allowed'
                              : 'bg-blue-600 text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500'
                          }`}
                        >
                          Previous
                        </button>
                        <button
                          onClick={() => setCurrentPage(prev => Math.min(prev + 1, totalPages))}
                          disabled={currentPage === totalPages}
                          className={`px-4 py-2 rounded-md font-medium transition-colors ${
                            currentPage === totalPages
                              ? 'bg-gray-200 text-gray-400 cursor-not-allowed'
                              : 'bg-blue-600 text-white hover:bg-blue-700 focus:outline-none focus:ring-2 focus:ring-blue-500'
                          }`}
                        >
                          Next
                        </button>
                      </div>
                    </div>
                    {/* Page numbers - show for applications or when totalPages <= 10 */}
                    {(selectedCategory === 'applications' || totalPages <= 10) && totalPages > 1 && (
                      <div className="flex justify-center gap-1 mt-4">
                        {Array.from({ length: totalPages }, (_, i) => i + 1).map((pageNum) => (
                          <button
                            key={pageNum}
                            onClick={() => setCurrentPage(pageNum)}
                            className={`px-3 py-1 rounded-md text-sm font-medium transition-colors ${
                              pageNum === currentPage
                                ? 'bg-blue-600 text-white'
                                : 'bg-gray-100 text-gray-700 hover:bg-gray-200'
                            }`}
                          >
                            {pageNum}
                          </button>
                        ))}
                      </div>
                    )}
                  </div>
                )}
              </>
            )}
          </div>
        )}
      </main>

      {/* Instagram post modal */}
      <CreateCompanyForRecruiterModal
        isOpen={createCompanyModalRecruiter !== null}
        recruiter={createCompanyModalRecruiter}
        onClose={() => setCreateCompanyModalRecruiter(null)}
        onSuccess={({ companyName, companyId }) => {
          const targetId = createCompanyModalRecruiter?.id;
          if (!targetId) return;
          setAdminSuccessToast('Company created and linked');
          setCreateCompanyModalRecruiter(null);
          setTableData((prev) =>
            prev.map((row) =>
              row.id === targetId
                ? {
                    ...row,
                    companyId: companyId ?? row.companyId ?? 'linked',
                    companyName,
                  }
                : row
            )
          );
        }}
      />

      {instagramModalJobId && (
        <InstagramPostModal
          jobId={instagramModalJobId}
          isRepost={!!tableData.find((entry) => entry.id === instagramModalJobId)?.instagramPostId}
          lastPostedAt={
            tableData.find((entry) => entry.id === instagramModalJobId)?.instagramPostedAt ?? null
          }
          postCount={
            tableData.find((entry) => entry.id === instagramModalJobId)?.instagramPostCount
          }
          posting={postingToInstagramJobId === instagramModalJobId}
          onClose={() => setInstagramModalJobId(null)}
          onConfirm={(payload) => handlePostToInstagram(instagramModalJobId, payload)}
        />
      )}
    </div>
  );
}

function AdminDashboardWrapper() {
  return (
    <Suspense fallback={
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
        <Navbar />
        <div className="flex items-center justify-center h-screen">
          <div className="text-center">
            <div className="inline-block animate-spin rounded-full h-8 w-8 border-b-2 border-blue-600 mb-4"></div>
            <p className="text-lg text-gray-600">Loading...</p>
          </div>
        </div>
      </div>
    }>
      <AdminDashboard />
    </Suspense>
  );
}

export default AdminDashboardWrapper;
