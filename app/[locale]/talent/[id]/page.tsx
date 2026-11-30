'use client';

import { Suspense, useState, useEffect } from 'react';
import { useParams, useRouter, useSearchParams } from 'next/navigation';
import Navbar from '@/app/components/Navbar';
import { useAuth } from '@/app/contexts/AuthContext';
import { candidatesApi } from '@/lib/api';
import Link from 'next/link';
import { TALENT_LIST_PATH } from '@/lib/talentRoutes';
import JobSelectionModal from '@/app/components/JobSelectionModal';
import TalentNetworkProfileView from '@/app/components/talentNetwork/TalentNetworkProfileView';
import WorkLocationProfileSection from '@/app/components/talentNetwork/WorkLocationProfileSection';
import type { WorkAuthorization } from '@/lib/talentNetwork/types';
import {
  formatAvailability,
  formatExperienceLevel,
} from '@/lib/talentNetwork/preferenceLabels';
import { getDisplayHeadline } from '@/lib/talentNetwork/profileHeadline';
import { reportContactClickBeacon } from '@/lib/contactClickBeacon';

interface CV {
  _id: string;
  fullName: string;
  profileHeadline?: string;
  email?: string;
  phone?: string;
  address?: string;
  /** Presence flags from API — values omitted until reveal. */
  hasEmail?: boolean;
  hasPhone?: boolean;
  summary?: string;
  experience: Array<{
    company: string;
    position: string;
    startDate: string;
    endDate?: string;
    description?: string;
  }>;
  education: Array<{
    institution: string;
    degree: string;
    field: string;
    startDate: string;
    endDate?: string;
  }>;
  skills: string[];
  certifications?: string[];
  professionalCertifications?: string[];
  experienceAndSkill?: string[];
  experienceLevel?: string;
  availability?: string;
  languages?: string[];
  lookingForWorkInAreas?: string[];
  pictures?: string[];
  jobSeeker: {
    _id: string;
    name: string;
    email?: string;
  };
  createdAt: string;
  updatedAt?: string;
  profileSchemaVersion?: number;
  nationalityCountry?: string;
  preferredWorkCountries?: string[];
  workEligibleCountries?: string[];
  euEeaWorkRights?: boolean;
  workAuthorizations?: WorkAuthorization[];
  verifiedCertificates?: any[];
  seasonalExperience?: any[];
  languageSkills?: any[];
}

function CVDetailContent() {
  const params = useParams();
  const router = useRouter();
  const searchParams = useSearchParams();
  const { user, loading: authLoading } = useAuth();
  const cvId = params?.id as string;
  const returnUrl = searchParams?.get('returnUrl') || TALENT_LIST_PATH;
  const [cv, setCv] = useState<CV | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [lightboxIndex, setLightboxIndex] = useState(0);
  const [isLightboxOpen, setIsLightboxOpen] = useState(false);
  const [isFavourite, setIsFavourite] = useState(false);
  const [togglingFavourite, setTogglingFavourite] = useState(false);
  const [checkingFavourite, setCheckingFavourite] = useState(false);
  const [hasContacted, setHasContacted] = useState(false);
  const [contacting, setContacting] = useState(false);
  const [showJobModal, setShowJobModal] = useState(false);
  const [availableJobs, setAvailableJobs] = useState<any[]>([]);
  const [showContactSuccessModal, setShowContactSuccessModal] = useState(false);
  const [profileLocked, setProfileLocked] = useState(false);
  const [lockedMessage, setLockedMessage] = useState('');
  const [revealedEmail, setRevealedEmail] = useState<string | null>(null);
  const [revealedPhone, setRevealedPhone] = useState<string | null>(null);
  const [revealingEmail, setRevealingEmail] = useState(false);
  const [revealingPhone, setRevealingPhone] = useState(false);
  const [revealError, setRevealError] = useState('');
  const [copyFeedback, setCopyFeedback] = useState('');
  const isRecruiterUser = user?.role === 'recruiter' || user?.role === 'admin';
  const isJobSeekerUser = user?.role === 'job-seeker';

  useEffect(() => {
    if (authLoading || !cvId) return;
    void loadCV();
    if (isRecruiterUser) {
      checkFavouriteStatus();
    }
  }, [user, cvId, authLoading, isRecruiterUser]);

  useEffect(() => {
    if (isRecruiterUser && cv) {
      void checkContactStatus();
    }
  }, [cv, isRecruiterUser]);

  const checkContactStatus = async () => {
    if (!user || !isRecruiterUser || !cv) return;
    
    try {
      const response = await fetch('/api/applications', {
        credentials: 'include',
      });
      
      if (response.ok) {
        const data = await response.json();
        const candidateId = cv.jobSeeker?._id ? String(cv.jobSeeker._id) : null;
        if (candidateId) {
          const hasContact = (data.applications || []).some((app: any) => {
            // Handle both populated object and ObjectId formats
            let appCandidateId: string | null = null;
            if (app.candidateId) {
              if (typeof app.candidateId === 'object' && app.candidateId._id) {
                appCandidateId = String(app.candidateId._id);
              } else {
                appCandidateId = String(app.candidateId);
              }
            }
            return appCandidateId === candidateId;
          });
          setHasContacted(hasContact);
        }
      }
    } catch (err: any) {
      // Silently fail - not critical
    }
  };

  useEffect(() => {
    if (cv && user && (user.role === 'recruiter' || user.role === 'admin')) {
      checkContactStatus();
    }
  }, [cv, user]);

  const handleContactCandidate = async (jobId?: string) => {
    if (!cv || !user || (user.role !== 'recruiter' && user.role !== 'admin') || contacting || hasContacted) return;
    
    const candidateId = cv.jobSeeker?._id ? String(cv.jobSeeker._id) : null;
    if (!candidateId) {
      alert('Unable to identify candidate. Please try again.');
      return;
    }
    
    setContacting(true);
    
    try {
      const response = await fetch('/api/applications', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
        },
        credentials: 'include',
        body: JSON.stringify({ candidateId, jobId }),
      });

      const data = await response.json();

      if (response.ok) {
        setHasContacted(true);
        setShowContactSuccessModal(true);
        setShowJobModal(false);
        setAvailableJobs([]);
      } else if (data.jobs && Array.isArray(data.jobs)) {
        // Multiple jobs available - show selection modal
        setAvailableJobs(data.jobs);
        setShowJobModal(true);
        setContacting(false);
      } else {
        alert(data.error || 'Failed to contact candidate. Please try again.');
      }
    } catch (err: any) {
      alert('Failed to contact candidate. Please try again.');
    } finally {
      if (!showJobModal) {
        setContacting(false);
      }
    }
  };

  const handleJobSelect = (jobId: string) => {
    handleContactCandidate(jobId);
  };

  const handleRevealContact = async (field: 'email' | 'phone') => {
    if (!cvId || !isRecruiterUser) return;
    setRevealError('');
    if (field === 'email') setRevealingEmail(true);
    else setRevealingPhone(true);
    try {
      const data = await candidatesApi.revealContact(cvId, field);
      if (field === 'email' && typeof data?.value === 'string') {
        setRevealedEmail(data.value);
      }
      if (field === 'phone' && typeof data?.value === 'string') {
        setRevealedPhone(data.value);
      }
    } catch (err: unknown) {
      setRevealError(
        err instanceof Error ? err.message : 'Unable to reveal contact details'
      );
    } finally {
      if (field === 'email') setRevealingEmail(false);
      else setRevealingPhone(false);
    }
  };

  const copyToClipboard = async (value: string, label: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopyFeedback(`${label} copied`);
      setTimeout(() => setCopyFeedback(''), 2000);
    } catch {
      setCopyFeedback('Copy failed');
      setTimeout(() => setCopyFeedback(''), 2000);
    }
  };

  const handleMailtoClick = () => {
    if (!cvId || !revealedEmail) return;
    reportContactClickBeacon(cvId, 'email');
  };

  const handleTelClick = () => {
    if (!cvId || !revealedPhone) return;
    reportContactClickBeacon(cvId, 'phone');
  };

  const checkFavouriteStatus = async () => {
    if (!user || (user.role !== 'recruiter' && user.role !== 'admin')) return;
    
    setCheckingFavourite(true);
    try {
      const data = await candidatesApi.checkFavourite(cvId);
      setIsFavourite(data.isFavourite);
    } catch (err: any) {
      // Silently fail - not critical
    } finally {
      setCheckingFavourite(false);
    }
  };

  const handleToggleFavourite = async () => {
    if (!user || (user.role !== 'recruiter' && user.role !== 'admin') || togglingFavourite) return;
    
    setTogglingFavourite(true);
    try {
      const data = await candidatesApi.toggleFavourite(cvId);
      setIsFavourite(data.isFavourite);
    } catch (err: any) {
      alert(err.message || 'Failed to update favourites. Please try again.');
    } finally {
      setTogglingFavourite(false);
    }
  };

  const loadCV = async () => {
    try {
      const response = await fetch(`/api/candidates-list/${cvId}`, {
        credentials: 'include',
      });

      if (!response.ok) {
        throw new Error('Failed to load profile');
      }

      const data = await response.json();
      if (data.locked) {
        setProfileLocked(true);
        setLockedMessage(
          typeof data.message === 'string'
            ? data.message
            : 'Create a free profile to browse Talent Network profiles.'
        );
        setCv(null);
        return;
      }
      setProfileLocked(false);
      setCv(data.cv);
    } catch (err: any) {
      setError(err.message || 'Failed to load profile');
    } finally {
      setLoading(false);
    }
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

  if (profileLocked) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
        <Navbar />
        <main className="max-w-4xl mx-auto px-4 py-12">
          <div className="bg-white rounded-lg shadow-lg p-8 text-center">
            <h1 className="text-2xl font-bold text-gray-900 mb-3">
              See how Talent Network works
            </h1>
            <p className="text-gray-600 mb-6 max-w-lg mx-auto">{lockedMessage}</p>
            <div className="flex flex-wrap justify-center gap-3">
              <Link
                href="/register"
                className="bg-blue-600 text-white px-5 py-2.5 rounded-md hover:bg-blue-700 font-medium"
              >
                Create a free profile
              </Link>
              <Link
                href="/login"
                className="bg-gray-100 text-gray-800 px-5 py-2.5 rounded-md hover:bg-gray-200 font-medium"
              >
                Log in
              </Link>
              <Link
                href={returnUrl}
                className="text-blue-600 hover:underline px-3 py-2.5"
              >
                ← Back to Talent
              </Link>
            </div>
          </div>
        </main>
      </div>
    );
  }

  if (error || !cv) {
    return (
      <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
        <Navbar />
        <main className="max-w-4xl mx-auto px-4 py-12">
          <div className="bg-white rounded-lg shadow-lg p-8">
            <div className="bg-red-100 border border-red-400 text-red-700 px-4 py-3 rounded mb-4">
              {error || 'Profile not found'}
            </div>
            <Link
              href={returnUrl}
              className="inline-flex items-center text-blue-600 hover:text-blue-800 font-semibold"
            >
              ← Back to {returnUrl.includes('/applications/') ? 'Application Details' : 'Profiles'}
            </Link>
          </div>
        </main>
      </div>
    );
  }

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
      <Navbar />
      <main className="max-w-4xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <Link
          href={returnUrl}
          className="inline-flex items-center text-blue-600 hover:text-blue-800 mb-6 font-semibold"
        >
          ← Back to {returnUrl.includes('/applications/') ? 'Application Details' : 'Profiles'}
        </Link>

        <div className="bg-white rounded-lg shadow-lg p-4 lg:p-8">
          <div className="flex flex-col gap-4 mb-6 lg:flex-row lg:justify-between lg:items-start">
            <div className="min-w-0 flex-1">
              <h1 className="text-2xl lg:text-3xl font-bold text-gray-900 min-w-0 break-words">{cv.fullName}</h1>
              <p className="mt-1 text-lg text-gray-600 line-clamp-2">
                {getDisplayHeadline(cv)}
              </p>
            </div>
            <div className="flex flex-col gap-2 w-full min-w-0 lg:w-auto lg:flex-row lg:gap-3 shrink-0">
              {user && (user.role === 'recruiter' || user.role === 'admin') && (
                <>
                  {hasContacted ? (
                    <div className="inline-flex items-center justify-center gap-2 px-4 py-2 bg-green-100 text-green-800 rounded font-semibold w-full lg:w-auto">
                      <span>✓</span>
                      <span>Contacted</span>
                    </div>
                  ) : (
                    <button
                      onClick={() => handleContactCandidate()}
                      disabled={contacting}
                      className="px-4 py-2 bg-blue-600 text-white rounded font-semibold hover:bg-blue-700 transition-colors disabled:opacity-50 disabled:cursor-not-allowed w-full lg:w-auto"
                    >
                      {contacting ? 'Contacting...' : 'Contact Candidate'}
                    </button>
                  )}
                  <button
                    onClick={handleToggleFavourite}
                    disabled={togglingFavourite || checkingFavourite}
                    className={`px-4 py-2 rounded font-semibold transition-colors w-full lg:w-auto ${
                      isFavourite
                        ? 'bg-yellow-500 text-white hover:bg-yellow-600'
                        : 'bg-gray-200 text-gray-700 hover:bg-gray-300'
                    } disabled:opacity-50 disabled:cursor-not-allowed`}
                  >
                    {togglingFavourite
                      ? 'Updating...'
                      : isFavourite
                      ? '★ My Favourite'
                      : '☆ Add to Favourites'}
                  </button>
                </>
              )}
            </div>
          </div>

          {/* Summary */}
          {cv.summary && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <div
                className="prose prose-p:text-gray-700 prose-li:text-gray-700 prose-blockquote:text-gray-700 max-w-none leading-relaxed"
                dangerouslySetInnerHTML={{ __html: cv.summary || '' }}
              />
            </div>
          )}

          {/* Looking for work in these areas */}
          {cv.lookingForWorkInAreas && cv.lookingForWorkInAreas.length > 0 && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Type of work</h2>
              <div className="flex flex-wrap gap-2">
                {cv.lookingForWorkInAreas.map((area: string, index: number) => (
                  <span
                    key={`area-${index}`}
                    className="px-3 py-1 bg-purple-100 text-purple-800 rounded-full text-sm font-medium"
                  >
                    {area}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Sports & Activities — shown for all schema versions */}
          {cv.experienceAndSkill && cv.experienceAndSkill.length > 0 && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Sports & Activities</h2>
              <div className="flex flex-wrap gap-2">
                {cv.experienceAndSkill.map((item: string, index: number) => (
                  <span
                    key={`sport-${index}`}
                    className="px-3 py-1 bg-blue-100 text-blue-800 rounded-full text-sm font-medium"
                  >
                    {item}
                  </span>
                ))}
              </div>
            </div>
          )}

          {(cv.experienceLevel || cv.availability) && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <div className="grid md:grid-cols-2 gap-6">
                {cv.experienceLevel && (
                  <div>
                    <p className="text-sm font-medium text-gray-500">Experience Level</p>
                    <p className="text-lg text-gray-900">{formatExperienceLevel(cv.experienceLevel)}</p>
                  </div>
                )}
                {cv.availability && (
                  <div>
                    <p className="text-sm font-medium text-gray-500">Availability</p>
                    <p className="text-lg text-gray-900">{formatAvailability(cv.availability)}</p>
                  </div>
                )}
              </div>
            </div>
          )}

          {cv.profileSchemaVersion === 2 ? (
            <TalentNetworkProfileView cv={cv} />
          ) : (
            <>
          <WorkLocationProfileSection
            data={{
              nationalityCountry: cv.nationalityCountry,
              preferredWorkCountries: cv.preferredWorkCountries,
              workEligibleCountries: cv.workEligibleCountries,
              euEeaWorkRights: cv.euEeaWorkRights,
              workAuthorizations: cv.workAuthorizations,
            }}
          />
          {/* Experience */}
          {cv.experience && cv.experience.length > 0 && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Work Experiences</h2>
              <div className="space-y-4">
                {cv.experience.map((exp: any, index: number) => (
                  <div key={index} className="bg-gray-50 p-4 rounded-lg">
                    <div className="flex justify-between items-start mb-2">
                      <div>
                        <h3 className="text-lg font-semibold text-gray-900">{exp.position}</h3>
                        <p className="text-gray-600">{exp.company}</p>
                      </div>
                      <div className="text-sm text-gray-500">
                        {exp.startDate && exp.endDate
                          ? `${exp.startDate} - ${exp.endDate}`
                          : exp.startDate
                            ? `Since ${exp.startDate}`
                            : '-'}
                      </div>
                    </div>
                    {exp.description && (
                      <p className="text-gray-700 mt-2 whitespace-pre-wrap">{exp.description}</p>
                    )}
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Education */}
          {cv.education && cv.education.length > 0 && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Education</h2>
              <div className="space-y-4">
                {cv.education.map((edu: any, index: number) => (
                  <div key={index} className="bg-gray-50 p-4 rounded-lg">
                    <div className="flex justify-between items-start mb-2">
                      <div>
                        <h3 className="text-lg font-semibold text-gray-900">{edu.degree}</h3>
                        <p className="text-gray-600">{edu.institution}</p>
                        {edu.field && <p className="text-sm text-gray-500 mt-1">{edu.field}</p>}
                      </div>
                      <div className="text-sm text-gray-500">
                        {edu.startDate && edu.endDate
                          ? `${edu.startDate} - ${edu.endDate}`
                          : edu.startDate
                            ? `Since ${edu.startDate}`
                            : '-'}
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          )}

          {/* Skills (generic only — sports shown above as Sports & Activities) */}
          {cv.skills && cv.skills.length > 0 && cv.skills.some((s: string) => s.trim() !== '') && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Skills</h2>
              <div className="flex flex-wrap gap-2">
                {cv.skills
                  .filter((skill: string) => skill.trim() !== '')
                  .map((skill: string, index: number) => (
                    <span
                      key={`skill-${index}`}
                      className="px-3 py-1 bg-blue-100 text-blue-800 rounded-full text-sm font-medium"
                    >
                      {skill}
                    </span>
                  ))}
              </div>
            </div>
          )}

          {/* Languages */}
          {cv.languages && cv.languages.length > 0 && (
            <div className="mb-6 pb-6 border-b border-gray-200">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Languages</h2>
              <div className="flex flex-wrap gap-2">
                {cv.languages.map((lang: string, index: number) => (
                  <span
                    key={`lang-${index}`}
                    className="px-3 py-1 bg-purple-100 text-purple-800 rounded-full text-sm font-medium"
                  >
                    {lang}
                  </span>
                ))}
              </div>
            </div>
          )}

          {/* Certifications */}
          {((cv.certifications &&
            cv.certifications.length > 0 &&
            cv.certifications.some((c: string) => c.trim() !== '')) ||
            (cv.professionalCertifications && cv.professionalCertifications.length > 0)) && (
              <div className="mb-6">
                <h2 className="text-2xl font-bold text-gray-900 mb-4">Certifications</h2>
                <div className="flex flex-wrap gap-2">
                  {/* Professional Certifications */}
                  {cv.professionalCertifications &&
                    cv.professionalCertifications.length > 0 &&
                    cv.professionalCertifications.map((cert: string, index: number) => (
                      <span
                        key={`professional-${index}`}
                        className="px-3 py-1 bg-green-100 text-green-800 rounded-full text-sm font-medium"
                      >
                        {cert}
                      </span>
                    ))}
                  {/* Other Certifications */}
                  {cv.certifications &&
                    cv.certifications
                      .filter((cert: string) => cert.trim() !== '')
                      .map((cert: string, index: number) => (
                        <span
                          key={`other-${index}`}
                          className="px-3 py-1 bg-green-100 text-green-800 rounded-full text-sm font-medium"
                        >
                          {cert}
                        </span>
                      ))}
                </div>
              </div>
            )}
            </>
          )}

          {/* Personal Information */}
          <div className="mb-6 pb-6 border-b border-gray-200">
            <h2 className="text-2xl font-bold text-gray-900 mb-4">Personal Information</h2>
            {isJobSeekerUser && (
              <p className="text-sm text-emerald-800 bg-emerald-50 border border-emerald-100 rounded-md px-3 py-2 mb-4">
                Contact details are hidden from other instructors. When your profile is published,
                recruiters may reveal email and phone; that access may be logged for platform
                security and product analytics.
              </p>
            )}
            {isRecruiterUser && (
              <p className="text-sm text-gray-600 mb-4">
                Revealing contact details is an explicit action and may be recorded for platform
                security and product analytics. A reveal or link click does not confirm that a
                message was sent or a call was completed.
              </p>
            )}
            {revealError && (
              <p className="text-sm text-red-700 mb-3">{revealError}</p>
            )}
            {copyFeedback && (
              <p className="text-sm text-emerald-700 mb-3">{copyFeedback}</p>
            )}
            <div className="grid md:grid-cols-2 gap-4">
              <div>
                <p className="text-sm font-medium text-gray-500">Full Name</p>
                <p className="text-lg text-gray-900">{cv.fullName || '-'}</p>
              </div>
              {isRecruiterUser && (
                <>
                  <div>
                    <p className="text-sm font-medium text-gray-500">Email</p>
                    {revealedEmail ? (
                      <div className="mt-1 space-y-2">
                        <p className="text-lg text-gray-900 break-all">{revealedEmail}</p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => copyToClipboard(revealedEmail, 'Email')}
                            className="text-sm px-3 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                          >
                            Copy
                          </button>
                          <a
                            href={`mailto:${revealedEmail}`}
                            onClick={handleMailtoClick}
                            className="text-sm px-3 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-700"
                          >
                            Email
                          </a>
                        </div>
                      </div>
                    ) : cv.hasEmail === false ? (
                      <p className="text-lg text-gray-500">Not available</p>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRevealContact('email')}
                        disabled={revealingEmail}
                        className="mt-1 text-sm px-3 py-2 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-60"
                      >
                        {revealingEmail ? 'Revealing…' : 'Reveal email'}
                      </button>
                    )}
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-500">Phone</p>
                    {revealedPhone ? (
                      <div className="mt-1 space-y-2">
                        <p className="text-lg text-gray-900">{revealedPhone}</p>
                        <div className="flex flex-wrap gap-2">
                          <button
                            type="button"
                            onClick={() => copyToClipboard(revealedPhone, 'Phone')}
                            className="text-sm px-3 py-1 rounded border border-gray-300 text-gray-700 hover:bg-gray-50"
                          >
                            Copy
                          </button>
                          <a
                            href={`tel:${revealedPhone}`}
                            onClick={handleTelClick}
                            className="text-sm px-3 py-1 rounded bg-indigo-600 text-white hover:bg-indigo-700"
                          >
                            Call
                          </a>
                        </div>
                      </div>
                    ) : cv.hasPhone === false ? (
                      <p className="text-lg text-gray-500">Not available</p>
                    ) : (
                      <button
                        type="button"
                        onClick={() => void handleRevealContact('phone')}
                        disabled={revealingPhone}
                        className="mt-1 text-sm px-3 py-2 rounded bg-indigo-600 text-white hover:bg-indigo-700 disabled:opacity-60"
                      >
                        {revealingPhone ? 'Revealing…' : 'Reveal phone'}
                      </button>
                    )}
                  </div>
                  <div>
                    <p className="text-sm font-medium text-gray-500">Address</p>
                    <p className="text-lg text-gray-900">{cv.address || '-'}</p>
                  </div>
                </>
              )}
            </div>
          </div>

          {/* Pictures */}
          {cv.pictures && cv.pictures.length > 0 && (
            <div className="mb-6">
              <h2 className="text-2xl font-bold text-gray-900 mb-4">Pictures</h2>
              <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                {cv.pictures.map((picture: string, index: number) => (
                  <button
                    key={index}
                    onClick={() => {
                      setLightboxIndex(index);
                      setIsLightboxOpen(true);
                    }}
                    className="w-full h-64 overflow-hidden rounded-lg border border-gray-300 p-0 hover:opacity-90 transition-opacity"
                    type="button"
                  >
                    <img
                      src={picture}
                      alt={`Profile picture ${index + 1}`}
                      className="w-full h-full object-cover"
                    />
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Lightbox */}
          {isLightboxOpen && cv?.pictures && cv.pictures.length > 0 && (
            <div
              className="fixed inset-0 bg-black/70 z-50 flex items-center justify-center p-4"
              onClick={() => setIsLightboxOpen(false)}
            >
              <div
                className="relative max-w-3xl w-full mx-auto"
                onClick={(event) => event.stopPropagation()}
              >
                <img
                  src={cv.pictures[lightboxIndex]}
                  alt={`Profile picture ${lightboxIndex + 1}`}
                  className="w-full h-[70vh] object-contain bg-black"
                />
                {cv.pictures && cv.pictures.length > 1 && (
                  <>
                    <button
                      type="button"
                      onClick={() =>
                        setLightboxIndex((prev) =>
                          prev === 0 ? (cv.pictures?.length ?? 1) - 1 : prev - 1
                        )
                      }
                      className="absolute top-1/2 -translate-y-1/2 left-2 bg-white/80 text-gray-900 rounded-full p-2 hover:bg-white transition-colors"
                    >
                      ‹
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setLightboxIndex((prev) =>
                          prev === (cv.pictures?.length ?? 1) - 1 ? 0 : prev + 1
                        )
                      }
                      className="absolute top-1/2 -translate-y-1/2 right-2 bg-white/80 text-gray-900 rounded-full p-2 hover:bg-white transition-colors"
                    >
                      ›
                    </button>
                  </>
                )}
                <button
                  type="button"
                  onClick={() => setIsLightboxOpen(false)}
                  className="absolute top-2 right-2 bg-white/80 text-gray-900 rounded-full p-2 hover:bg-white transition-colors"
                >
                  ✕
                </button>
              </div>
            </div>
          )}
        </div>
      </main>
      <JobSelectionModal
        isOpen={showJobModal}
        jobs={availableJobs}
        onSelect={handleJobSelect}
        onClose={() => {
          setShowJobModal(false);
          setAvailableJobs([]);
          setContacting(false);
        }}
        candidateName={cv?.fullName}
      />

      {/* Contact Success Modal */}
      {showContactSuccessModal && (
        <div className="fixed inset-0 bg-black bg-opacity-50 flex items-center justify-center z-50 p-4">
          <div className="bg-white rounded-lg shadow-lg p-8 max-w-md w-full text-center">
            <div className="mb-4 flex justify-center items-center" style={{ minHeight: '200px' }}>
              <img
                src="/success-chicken.gif"
                alt="Success"
                className="max-w-xs w-auto h-auto"
                style={{ maxHeight: '300px', display: 'block', objectFit: 'contain' }}
                onError={(e) => {
                  console.error('Failed to load success GIF:', e);
                }}
              />
            </div>
            <h2 className="text-2xl font-bold text-gray-900 mb-4">
              Candidate contacted
            </h2>
            <p className="text-gray-600 mb-4">
              Chickenloop has sent an email to this candidate letting them know that you are interested in their profile.
              The candidate has been invited to contact you directly or submit an application.
            </p>
            <p className="text-sm text-gray-500 mb-3">
              Recruiting for a specific position? Publish your job on Chickenloop to
              reach more qualified watersports professionals.
            </p>
            <p className="mb-6">
              <Link
                href="/recruiter/jobs/new"
                className="text-sm text-blue-600 hover:text-blue-800 underline underline-offset-2"
                onClick={() => setShowContactSuccessModal(false)}
              >
                Publish a job
              </Link>
            </p>
            <button
              onClick={() => setShowContactSuccessModal(false)}
              className="w-full bg-blue-600 text-white py-2 px-4 rounded-md hover:bg-blue-700 font-semibold transition-colors"
            >
              Close
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export default function CVDetailPage() {
  return (
    <Suspense
      fallback={
        <div className="min-h-screen bg-gray-50 flex items-center justify-center">
          <p className="text-gray-600">Loading...</p>
        </div>
      }
    >
      <CVDetailContent />
    </Suspense>
  );
}