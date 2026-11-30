import { getApiRouter } from '@/lib/apiRouterRef';
import {
  looksLikePayloadTooLargeError,
  PAYLOAD_TOO_LARGE_USER_MESSAGE,
} from '@/lib/jobPostPayload';

const API_BASE = '/api';

function handleCompanyProfileIncompleteRedirect(detail?: string) {
  if (typeof window === 'undefined') return;
  const path = detail
    ? `/complete-company-profile?reason=${encodeURIComponent(detail)}`
    : '/complete-company-profile';
  const router = getApiRouter();
  if (router) {
    router.replace(path);
  } else {
    window.location.replace(path);
  }
}

export async function apiRequest(
  endpoint: string,
  options: RequestInit = {}
): Promise<any> {
  const response = await fetch(`${API_BASE}${endpoint}`, {
    ...options,
    headers: {
      'Content-Type': 'application/json',
      ...options.headers,
    },
    credentials: 'include',
  });

  // Check if response is JSON before trying to parse
  const contentType = response.headers.get('content-type');
  const text = await response.text();

  if (
    response.status === 413 ||
    (!response.ok && looksLikePayloadTooLargeError(text))
  ) {
    throw new Error(PAYLOAD_TOO_LARGE_USER_MESSAGE);
  }

  let data: unknown;

  if (contentType && contentType.includes('application/json')) {
    try {
      data = text ? JSON.parse(text) : {};
    } catch {
      console.error('Invalid JSON from API:', { url: `${API_BASE}${endpoint}`, preview: text.substring(0, 200) });
      throw new Error('Invalid response from server');
    }
  } else {
    // No JSON Content-Type: try to parse anyway (some proxies strip headers)
    const trimmed = text.trim();
    if (response.status === 401) {
      // Expected when not logged in – never log as error (body may be empty or HTML)
      throw new Error('Unauthorized');
    }
    if (trimmed && (trimmed.startsWith('{') || trimmed.startsWith('['))) {
      try {
        data = JSON.parse(text);
      } catch {
        data = null;
      }
    } else {
      data = null;
    }
    if (data == null) {
      // /auth/me is only used for session check – any non-JSON response treat as unauthenticated, don't log
      if (endpoint === '/auth/me') {
        throw new Error('Unauthorized');
      }
      // Truly non-JSON (e.g. HTML error page) – log and throw
      console.error('Non-JSON response received:', {
        status: response.status,
        statusText: response.statusText,
        url: `${API_BASE}${endpoint}`,
        preview: text.substring(0, 200),
      });
      throw new Error(
        response.status === 500
          ? 'Server error. Please check the server logs.'
          : response.status === 404
            ? 'API endpoint not found. Please check the endpoint URL.'
            : `Unexpected response format. Status: ${response.status} ${response.statusText}`
      );
    }
  }

  const dataObj = data as Record<string, unknown> | null;
  if (!response.ok) {
    const errStr = dataObj?.error != null ? String(dataObj.error) : '';
    const bodyHaystack = `${errStr} ${JSON.stringify(dataObj ?? {})}`;
    if (
      response.status === 413 ||
      looksLikePayloadTooLargeError(text) ||
      looksLikePayloadTooLargeError(bodyHaystack)
    ) {
      throw new Error(PAYLOAD_TOO_LARGE_USER_MESSAGE);
    }
    // COMPANY_PROFILE_INCOMPLETE: redirect recruiters to complete profile
    if (response.status === 403 && dataObj?.error === 'COMPANY_PROFILE_INCOMPLETE') {
      handleCompanyProfileIncompleteRedirect(dataObj.detail as string | undefined);
      const msg = dataObj.detail
        ? `COMPANY_PROFILE_INCOMPLETE: ${dataObj.detail}`
        : dataObj.error;
      throw new Error(String(msg ?? 'An error occurred'));
    }
    throw new Error(String(dataObj?.error ?? 'An error occurred'));
  }

  return data;
}

export const authApi = {
  register: (data: {
    email: string;
    password: string;
    name: string;
    role: string;
    turnstileToken?: string | null;
    website?: string;
    acquisition?: Record<string, unknown> | null;
  }) =>
    apiRequest('/auth/register', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  attachAcquisition: (data: Record<string, unknown>) =>
    apiRequest('/auth/acquisition', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  login: (data: { email: string; password: string }) =>
    apiRequest('/auth/login', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  logout: () =>
    apiRequest('/auth/logout', {
      method: 'POST',
    }),
  me: () => apiRequest('/auth/me'),
  forgotPassword: (data: { email: string }) =>
    apiRequest('/auth/forgot-password', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  resetPassword: (data: { token: string; newPassword: string }) =>
    apiRequest('/auth/reset-password', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
};

export const jobsApi = {
  getAll: (endpoint?: string) => apiRequest(endpoint || '/jobs'),
  getOne: (id: string) => apiRequest(`/jobs/${id}`),
  getMyJobs: () => apiRequest('/jobs/my'),
  /** Published jobs with talent match counts + /talent deep-links (recruiter dashboard). */
  getTalentMatches: () => apiRequest('/recruiter/jobs/talent-matches'),
  create: (data: any) =>
    apiRequest('/jobs', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: any) =>
    apiRequest(`/jobs/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiRequest(`/jobs/${id}`, {
      method: 'DELETE',
    }),
  toggleFavourite: (id: string) =>
    apiRequest(`/jobs/${id}/favourite`, {
      method: 'POST',
    }),
  checkFavourite: (id: string) => apiRequest(`/jobs/${id}/favourite`),
  getFavourites: () => apiRequest('/jobs/favourites'),
};

export const cvApi = {
  get: () => apiRequest('/profile'),
  create: (data: any) =>
    apiRequest('/profile', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (data: any) =>
    apiRequest('/profile', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  generateHeadline: (data?: {
    lookingForWorkInAreas?: string[];
    experienceAndSkill?: string[];
    verifiedCertificates?: unknown[];
    seasonalExperience?: unknown[];
  }) =>
    apiRequest('/profile/generate-headline', {
      method: 'POST',
      body: JSON.stringify(data ?? {}),
    }),
  delete: () =>
    apiRequest('/profile', {
      method: 'DELETE',
    }),
  togglePublish: () =>
    apiRequest('/profile/toggle-publish', {
      method: 'POST',
    }),
  uploadCertificateDocument: async (file: File) => {
    const formData = new FormData();
    formData.append('document', file);
    const token = typeof window !== 'undefined' ? localStorage.getItem('token') : null;
    const headers: HeadersInit = {};
    if (token) headers['Authorization'] = `Bearer ${token}`;
    const response = await fetch('/api/profile/certificates/upload', {
      method: 'POST',
      headers,
      body: formData,
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Upload failed');
    return data as { url: string };
  },
};

export const talentNetworkApi = {
  getAccess: () => apiRequest('/talent-network/enabled'),
  dismissIntro: (campaignId: string) =>
    apiRequest('/talent-network/intro/dismiss', {
      method: 'POST',
      body: JSON.stringify({ campaignId }),
    }),
  referenceAction: (
    experienceEntryId: string,
    action: 'remind' | 'cancel' | 'resend' | 'resend_fyi'
  ) =>
    apiRequest('/talent-network/reference-actions', {
      method: 'POST',
      body: JSON.stringify({ experienceEntryId, action }),
    }),
};

export const savedSearchesApi = {
  getAll: () => apiRequest('/saved-searches'),
  create: (data: any) =>
    apiRequest('/saved-searches', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: any) =>
    apiRequest(`/saved-searches/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiRequest(`/saved-searches/${id}`, {
      method: 'DELETE',
    }),
};

export const talentSavedSearchesApi = {
  getAll: () => apiRequest('/talent-saved-searches'),
  create: (data: {
    name: string;
    filters: import('@/lib/candidateSearchParams').CandidateSearchParams;
    frequency?: string;
    active?: boolean;
  }) =>
    apiRequest('/talent-saved-searches', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (
    id: string,
    data: {
      name?: string;
      filters?: import('@/lib/candidateSearchParams').CandidateSearchParams;
      frequency?: string;
      active?: boolean;
    }
  ) =>
    apiRequest(`/talent-saved-searches/${id}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiRequest(`/talent-saved-searches/${id}`, {
      method: 'DELETE',
    }),
};

export const applicationsApi = {
  getMyApplications: () => apiRequest('/my-applications'),
  getOne: (applicationId: string) => apiRequest(`/applications/${applicationId}`),
  updateStatus: (applicationId: string, status: string, recruiterNotes?: string, adminNotes?: string) =>
    apiRequest(`/applications/${applicationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ 
        status, 
        ...(recruiterNotes !== undefined && { recruiterNotes }),
        ...(adminNotes !== undefined && { adminNotes }),
      }),
    }),
  updatePublished: (applicationId: string, published: boolean) =>
    apiRequest(`/applications/${applicationId}`, {
      method: 'PATCH',
      body: JSON.stringify({ published }),
    }),
  adminAction: (applicationId: string, action: 'archive' | 'unarchive') =>
    apiRequest(`/applications/${applicationId}/admin`, {
      method: 'POST',
      body: JSON.stringify({ action }),
    }),
  contactCandidate: (applicationId: string) =>
    apiRequest(`/applications/${applicationId}/contact`, {
      method: 'POST',
    }),
  archive: (applicationId: string, archivedByJobSeeker?: boolean, archivedByRecruiter?: boolean) =>
    apiRequest(`/applications/${applicationId}/archive`, {
      method: 'PATCH',
      body: JSON.stringify({ archivedByJobSeeker, archivedByRecruiter }),
    }),
  withdraw: (applicationId: string) =>
    apiRequest(`/applications/${applicationId}/withdraw`, {
      method: 'POST',
    }),
};

export const companyApi = {
  get: () => apiRequest('/company'),
  create: (data: any) =>
    apiRequest('/company', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (data: any) =>
    apiRequest('/company', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: () =>
    apiRequest('/company', {
      method: 'DELETE',
    }),
};

export const candidatesApi = {
  getAll: () => apiRequest('/candidates-list'),
  getOne: (id: string) => apiRequest(`/candidates-list/${id}`),
  revealContact: (id: string, field: 'email' | 'phone') =>
    apiRequest(`/candidates-list/${id}/reveal`, {
      method: 'POST',
      body: JSON.stringify({ field }),
    }),
  contactClick: (id: string, channel: 'email' | 'phone') =>
    apiRequest(`/candidates-list/${id}/contact-click`, {
      method: 'POST',
      body: JSON.stringify({ channel }),
    }),
  toggleFavourite: (id: string) =>
    apiRequest(`/candidates-list/${id}/favourite`, {
      method: 'POST',
    }),
  checkFavourite: (id: string) => apiRequest(`/candidates-list/${id}/favourite`),
  getFavourites: () => apiRequest('/candidates-list/favourites'),
  updateFavouriteAlerts: (
    id: string,
    data: { notifyWhenAvailableNow?: boolean; notifyWhenAvailableSoon?: boolean }
  ) =>
    apiRequest(`/candidates-list/${id}/favourite-alerts`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
};

export const accountApi = {
  update: (data: { name?: string; email?: string }) =>
    apiRequest('/account', {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: () =>
    apiRequest('/account', {
      method: 'DELETE',
    }),
  changePassword: (data: { currentPassword: string; newPassword: string }) =>
    apiRequest('/account/change-password', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
};

export const adminApi = {
  getUsers: (params?: { search?: string; email?: string; sortBy?: string; sortOrder?: 'asc' | 'desc'; role?: string }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.email) queryParams.set('email', params.email);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    if (params?.role) queryParams.set('role', params.role);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/users${queryString ? `?${queryString}` : ''}`);
  },
  getUser: (id: string) => apiRequest(`/admin/users/${id}`),
  updateUser: (id: string, data: any) =>
    apiRequest(`/admin/users/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteUser: (id: string) =>
    apiRequest(`/admin/users/${id}`, {
      method: 'DELETE',
    }),
  blockEmail: (email: string) =>
    apiRequest('/admin/blocked-emails', {
      method: 'POST',
      body: JSON.stringify({ email }),
    }),
  unblockEmail: (email: string) =>
    apiRequest(`/admin/blocked-emails?email=${encodeURIComponent(email)}`, {
      method: 'DELETE',
    }),
  getJobs: (params?: { search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc' }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/jobs${queryString ? `?${queryString}` : ''}`);
  },
  getJob: (id: string) => apiRequest(`/admin/jobs/${id}`),
  updateJob: (id: string, data: any) =>
    apiRequest(`/admin/jobs/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteJob: (id: string) =>
    apiRequest(`/admin/jobs/${id}`, {
      method: 'DELETE',
    }),
  repairJobRelationships: (body: {
    jobId: string;
    recruiterId: string;
    companyId?: string;
    createCompany?: { name: string };
  }) =>
    apiRequest('/admin/repair-job-relationships', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getCompanies: (params?: { search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc' }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/companies${queryString ? `?${queryString}` : ''}`);
  },
  getCompany: (id: string) => apiRequest(`/admin/companies/${id}`),
  createCompany: (recruiterId: string, data: Record<string, unknown>) =>
    apiRequest('/admin/companies', {
      method: 'POST',
      body: JSON.stringify({ recruiterId, ...data }),
    }),
  getCompanyRelationships: (companyId: string) =>
    apiRequest(`/admin/repair-company-relationships?companyId=${encodeURIComponent(companyId)}`),
  repairCompanyRelationships: (body: { companyId: string; ownerRecruiterId?: string; recruiterIds?: string[] }) =>
    apiRequest('/admin/repair-company-relationships', {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  updateCompany: (id: string, data: any) =>
    apiRequest(`/admin/companies/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  deleteCompany: (id: string) =>
    apiRequest(`/admin/companies/${id}`, {
      method: 'DELETE',
    }),
  getAuditLogs: (params?: {
    limit?: number;
    offset?: number;
    action?: string;
    entityType?: string;
    userId?: string;
  }) => {
    const queryParams = new URLSearchParams();
    if (params) {
      if (params.limit !== undefined) {
        queryParams.append('limit', params.limit.toString());
      }
      if (params.offset !== undefined) {
        queryParams.append('offset', params.offset.toString());
      }
      if (params.action) {
        queryParams.append('action', params.action);
      }
      if (params.entityType) {
        queryParams.append('entityType', params.entityType);
      }
      if (params.userId) {
        queryParams.append('userId', params.userId);
      }
    }
    const queryString = queryParams.toString();
    const endpoint = queryString
      ? `/admin/audit-logs?${queryString}`
      : '/admin/audit-logs';
    return apiRequest(endpoint);
  },
  getStatistics: (params?: { period?: string }) => {
    const queryParams = new URLSearchParams();
    if (params?.period) queryParams.set('period', params.period);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/statistics${queryString ? `?${queryString}` : ''}`);
  },
  getCVs: (params?: { search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc' }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/profiles${queryString ? `?${queryString}` : ''}`);
  },
  getCV: (id: string) => apiRequest(`/admin/profiles/${id}`),
  updateCV: (id: string, data: any) =>
    apiRequest(`/admin/profiles/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  getVerificationQueue: (status = 'pending_review') =>
    apiRequest(`/admin/verification/certificates?status=${encodeURIComponent(status)}`),
  getVerificationStats: () => apiRequest('/admin/verification/stats'),
  updateCertificateVerification: (
    cvId: string,
    certId: string,
    data: { action: 'verify' | 'reject'; adminNote?: string }
  ) =>
    apiRequest(`/admin/verification/certificates/${cvId}/${certId}`, {
      method: 'PATCH',
      body: JSON.stringify(data),
    }),
  getApplications: (filters?: {
    status?: string;
    company?: string;
    jobTitle?: string;
    jobSeeker?: string;
    page?: number;
    sortBy?: string;
    sortOrder?: 'asc' | 'desc';
  }) => {
    const queryParams = new URLSearchParams();
    if (filters) {
      if (filters.status) queryParams.append('status', filters.status);
      if (filters.company) queryParams.append('company', filters.company);
      if (filters.sortBy) queryParams.append('sortBy', filters.sortBy);
      if (filters.sortOrder) queryParams.append('sortOrder', filters.sortOrder);
      if (filters.jobTitle) queryParams.append('jobTitle', filters.jobTitle);
      if (filters.jobSeeker) queryParams.append('jobSeeker', filters.jobSeeker);
      if (filters.page) queryParams.append('page', filters.page.toString());
    }
    const queryString = queryParams.toString();
    const endpoint = queryString ? `/admin/applications?${queryString}` : '/admin/applications';
    return apiRequest(endpoint);
  },
  getCareerAdvice: (params?: { search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc' }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/career-advice${queryString ? `?${queryString}` : ''}`);
  },
  getExperiments: () => apiRequest('/admin/experiments'),
  createExperiment: (data: Record<string, unknown>) =>
    apiRequest('/admin/experiments', { method: 'POST', body: JSON.stringify(data) }),
  updateExperiment: (id: string, data: Record<string, unknown>) =>
    apiRequest(`/admin/experiments/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteExperiment: (id: string) =>
    apiRequest(`/admin/experiments/${id}`, { method: 'DELETE' }),
  getExperimentBanners: (experimentId: string) =>
    apiRequest(`/admin/experiments/${experimentId}/banners`),
  createExperimentBanner: (experimentId: string, data: Record<string, unknown>) =>
    apiRequest(`/admin/experiments/${experimentId}/banners`, {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  updateMarketingBanner: (id: string, data: Record<string, unknown>) =>
    apiRequest(`/admin/marketing-banners/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteMarketingBanner: (id: string) =>
    apiRequest(`/admin/marketing-banners/${id}`, { method: 'DELETE' }),
  getMarketingPlacements: (experimentId?: string) => {
    const q = experimentId ? `?experimentId=${encodeURIComponent(experimentId)}` : '';
    return apiRequest(`/admin/marketing-placements${q}`);
  },
  createMarketingPlacement: (data: Record<string, unknown>) =>
    apiRequest('/admin/marketing-placements', { method: 'POST', body: JSON.stringify(data) }),
  updateMarketingPlacement: (id: string, data: Record<string, unknown>) =>
    apiRequest(`/admin/marketing-placements/${id}`, { method: 'PUT', body: JSON.stringify(data) }),
  deleteMarketingPlacement: (id: string) =>
    apiRequest(`/admin/marketing-placements/${id}`, { method: 'DELETE' }),
  getExperimentAnalytics: (experimentId: string) =>
    apiRequest(`/admin/experiments/analytics?experimentId=${encodeURIComponent(experimentId)}`),
  getEquipmentWaitlist: (params?: { search?: string; sortBy?: string; sortOrder?: 'asc' | 'desc' }) => {
    const queryParams = new URLSearchParams();
    if (params?.search) queryParams.set('search', params.search);
    if (params?.sortBy) queryParams.set('sortBy', params.sortBy);
    if (params?.sortOrder) queryParams.set('sortOrder', params.sortOrder);
    const queryString = queryParams.toString();
    return apiRequest(`/admin/equipment-waitlist${queryString ? `?${queryString}` : ''}`);
  },
  getSurveyStats: () => apiRequest('/admin/surveys'),
  getTalentUsageStats: (params?: {
    period?: string;
    days?: 7 | 30 | 90;
    includeAdmin?: boolean;
  }) => {
    const queryParams = new URLSearchParams();
    if (params?.period) queryParams.set('period', params.period);
    if (params?.days) queryParams.set('days', String(params.days));
    if (params?.includeAdmin) queryParams.set('includeAdmin', '1');
    const queryString = queryParams.toString();
    return apiRequest(`/admin/talent-usage${queryString ? `?${queryString}` : ''}`);
  },
};

export const careerAdviceApi = {
  getAll: (includeUnpublished?: boolean) => {
    const query = includeUnpublished ? '?includeUnpublished=true' : '';
    return apiRequest(`/career-advice${query}`);
  },
  getOne: (id: string) => apiRequest(`/career-advice/${id}`),
  create: (data: { title: string; picture?: string; content: string; published?: boolean }) =>
    apiRequest('/career-advice', {
      method: 'POST',
      body: JSON.stringify(data),
    }),
  update: (id: string, data: { title?: string; picture?: string; content?: string; published?: boolean }) =>
    apiRequest(`/career-advice/${id}`, {
      method: 'PUT',
      body: JSON.stringify(data),
    }),
  delete: (id: string) =>
    apiRequest(`/career-advice/${id}`, {
      method: 'DELETE',
    }),
};
