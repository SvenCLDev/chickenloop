import type { Metadata } from 'next';
import { permanentRedirect } from 'next/navigation';
import Link from 'next/link';
import Navbar from '@/app/components/Navbar';
import JobCard from '@/app/components/JobCard';
import { getJobs } from '@/lib/jobs';
import {
  KITESURFING_DESTINATION_LINKS,
  KITESURFING_JOBS_FAQS,
  KITESURFING_JOBS_META,
  buildKitesurfingJobsBreadcrumbJsonLd,
  buildKitesurfingJobsFaqJsonLd,
} from '@/lib/seo/kitesurfingJobsLanding';
import { kitesurfingJobsLandingAbsoluteUrl } from '@/lib/seo/jobsListingCanonical';

const VACANCIES_LIMIT = 20;

type PageProps = {
  params: Promise<{ locale: string }>;
};

function assertEnLocale(locale: string): asserts locale is 'en' {
  if (locale !== 'en') {
    permanentRedirect('/en/jobs/kitesurfing-jobs');
  }
}

export async function generateMetadata({ params }: PageProps): Promise<Metadata> {
  const { locale } = await params;
  if (locale !== 'en') {
    permanentRedirect('/en/jobs/kitesurfing-jobs');
  }

  const canonical = kitesurfingJobsLandingAbsoluteUrl();

  return {
    title: KITESURFING_JOBS_META.title,
    description: KITESURFING_JOBS_META.description,
    alternates: {
      canonical,
      // English-only launch: omit de/es hreflang until translated (decision 2C).
    },
    robots: { index: true, follow: true },
    openGraph: {
      title: KITESURFING_JOBS_META.title,
      description: KITESURFING_JOBS_META.description,
      url: canonical,
      locale: 'en_US',
      type: 'website',
    },
  };
}

export default async function KitesurfingJobsLandingPage({ params }: PageProps) {
  const { locale: localeParam } = await params;
  assertEnLocale(localeParam);

  const { jobs, totalCount } = await getJobs({
    page: 1,
    limit: VACANCIES_LIMIT,
    filters: { activity: 'kitesurfing' },
  });

  const breadcrumbJsonLd = buildKitesurfingJobsBreadcrumbJsonLd();
  const faqJsonLd = buildKitesurfingJobsFaqJsonLd();

  return (
    <div className="min-h-screen bg-gradient-to-br from-blue-50 to-cyan-50">
      <Navbar />
      <main className="max-w-7xl mx-auto px-4 sm:px-6 lg:px-8 py-12">
        <nav aria-label="Breadcrumb" className="mb-6 text-sm text-gray-600">
          <ol className="flex flex-wrap items-center gap-2">
            <li>
              <Link href="/" className="text-blue-600 hover:underline">
                Home
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li>
              <Link href="/jobs" className="text-blue-600 hover:underline">
                Jobs
              </Link>
            </li>
            <li aria-hidden="true">/</li>
            <li className="text-gray-900 font-medium">Kitesurfing Jobs</li>
          </ol>
        </nav>

        <header className="mb-10 max-w-3xl">
          <h1 className="text-3xl sm:text-4xl font-bold text-gray-900 mb-4">
            Kitesurfing Jobs
          </h1>
          <p className="text-lg text-gray-700 leading-relaxed mb-4">
            Chickenloop connects kitesurfing professionals with schools and employers
            worldwide. Whether you are looking for kitesurfing instructor jobs,
            kiteboarding roles, or seasonal work abroad, browse live vacancies and build a
            profile that recruiters can find.
          </p>
          <div className="flex flex-wrap gap-3">
            <a
              href="#current-vacancies"
              className="inline-flex px-5 py-2.5 bg-blue-600 text-white rounded-md font-semibold hover:bg-blue-700"
            >
              Browse current jobs
            </a>
            <Link
              href="/jobs?activity=kitesurfing"
              className="inline-flex px-5 py-2.5 bg-white text-blue-700 border border-blue-200 rounded-md font-semibold hover:bg-blue-50"
            >
              Open job filters
            </Link>
          </div>
        </header>

        <section id="current-vacancies" className="mb-14">
          <h2 className="text-2xl font-bold text-gray-900 mb-2">
            Current kitesurfing vacancies
          </h2>
          <p className="text-gray-600 mb-6">
            {totalCount > 0
              ? `${totalCount} published kitesurfing ${totalCount === 1 ? 'role' : 'roles'} on Chickenloop right now.`
              : 'Live openings appear here as schools publish kitesurfing roles.'}
          </p>

          {jobs.length > 0 ? (
            <>
              <div className="grid grid-cols-1 sm:grid-cols-2 lg:grid-cols-3 gap-6 mb-6">
                {jobs.map((job, index) => (
                  <JobCard key={job._id} job={job} priority={index === 0} />
                ))}
              </div>
              {totalCount > jobs.length && (
                <p className="text-sm text-gray-600">
                  Showing {jobs.length} of {totalCount}.{' '}
                  <Link
                    href="/jobs?activity=kitesurfing"
                    className="text-blue-600 hover:underline font-medium"
                  >
                    Browse all kitesurfing jobs
                  </Link>
                </p>
              )}
            </>
          ) : (
            <div className="rounded-lg border border-dashed border-gray-300 bg-white/70 p-8 text-center">
              <p className="text-gray-700 mb-4">
                No open kitesurfing roles right now. Create a free profile so you are ready
                when new instructor and kiteboarding vacancies go live.
              </p>
              <Link
                href="/register"
                className="inline-flex px-5 py-2.5 bg-blue-600 text-white rounded-md font-semibold hover:bg-blue-700"
              >
                Create a free account
              </Link>
            </div>
          )}
        </section>

        <section className="mb-14 max-w-3xl prose prose-gray">
          <h2 className="text-2xl font-bold text-gray-900 mb-4">
            Working in kitesurfing careers
          </h2>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            Types of kitesurfing jobs
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            Schools hire instructors, assistant instructors, centre managers, rental and
            shop staff, photographers, and seasonal helpers. Some roles combine teaching
            with gear maintenance or guest coordination. Kiteboarding jobs may sit under
            the same activity tag on Chickenloop when employers teach twin-tip or foil
            programmes.
          </p>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            Kitesurfing instructor responsibilities
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            Instructors assess conditions, brief students, teach progressive lessons,
            supervise water safety, and look after kit. Employers often expect clear
            communication with guests, punctuality for lesson blocks, and teamwork with
            other coaches on busy beaches.
          </p>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            Qualifications and certificates
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            A recognised instructor qualification (for example IKO or VDWS) and first aid
            are commonly requested. Some destinations add local requirements or insurance
            rules. Listings on Chickenloop usually state which certificates the school
            expects — read each post carefully before you apply.
          </p>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            Experience and languages
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            Prior teaching seasons, rescue training and strong riding skills help. English
            is useful almost everywhere; Spanish, Portuguese, German, French, Italian and
            other languages are valuable where guest groups are local or mixed.
          </p>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            Seasonal and international opportunities
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            Many kitesurfing instructor vacancies follow wind seasons in Europe, Africa,
            the Americas and Asia. Contracts can run a few months or a full season, with
            or without accommodation. Check work-permit needs for the country before you
            commit.
          </p>

          <h3 className="text-xl font-semibold text-gray-900 mt-8 mb-2">
            How to find and apply on Chickenloop
          </h3>
          <p className="text-gray-700 leading-relaxed mb-4">
            Browse the vacancies above, open a job for full details, and apply when signed
            in as a job seeker. You can also create a Talent Network profile so recruiters
            searching for kitesurfing instructors can contact you directly.
          </p>
        </section>

        <section className="mb-14">
          <h2 className="text-2xl font-bold text-gray-900 mb-4">Popular destinations</h2>
          <p className="text-gray-600 mb-4 max-w-3xl">
            Explore live market insights for watersports hiring. These pages use published
            Chickenloop listings — they are not separate job boards.
          </p>
          <ul className="grid sm:grid-cols-2 gap-3">
            {KITESURFING_DESTINATION_LINKS.map((item) => (
              <li key={item.href}>
                <Link
                  href={item.href}
                  className="block rounded-lg bg-white border border-gray-200 px-4 py-3 text-blue-700 hover:border-blue-300 hover:bg-blue-50 font-medium"
                >
                  {item.label}
                </Link>
              </li>
            ))}
          </ul>
        </section>

        <section className="mb-14 max-w-3xl">
          <h2 className="text-2xl font-bold text-gray-900 mb-4">
            Frequently asked questions
          </h2>
          <dl className="space-y-6">
            {KITESURFING_JOBS_FAQS.map((faq) => (
              <div key={faq.question}>
                <dt className="text-lg font-semibold text-gray-900 mb-2">
                  {faq.question}
                </dt>
                <dd className="text-gray-700 leading-relaxed">{faq.answer}</dd>
              </div>
            ))}
          </dl>
        </section>

        <section className="rounded-lg bg-white border border-blue-100 p-8 text-center mb-8">
          <h2 className="text-2xl font-bold text-gray-900 mb-3">
            Ready for your next kitesurfing role?
          </h2>
          <p className="text-gray-600 mb-6 max-w-2xl mx-auto">
            Browse live kitesurfing jobs, create a free job seeker profile, or join the
            Chickenloop Talent Network so schools can find you.
          </p>
          <div className="flex flex-wrap justify-center gap-3">
            <Link
              href="/jobs?activity=kitesurfing"
              className="inline-flex px-5 py-2.5 bg-blue-600 text-white rounded-md font-semibold hover:bg-blue-700"
            >
              Browse kitesurfing jobs
            </Link>
            <Link
              href="/register"
              className="inline-flex px-5 py-2.5 bg-white text-blue-700 border border-blue-200 rounded-md font-semibold hover:bg-blue-50"
            >
              Create a free profile
            </Link>
            <Link
              href="/talent"
              className="inline-flex px-5 py-2.5 bg-white text-blue-700 border border-blue-200 rounded-md font-semibold hover:bg-blue-50"
            >
              Join the Talent Network
            </Link>
          </div>
        </section>
      </main>

      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(breadcrumbJsonLd) }}
      />
      <script
        type="application/ld+json"
        dangerouslySetInnerHTML={{ __html: JSON.stringify(faqJsonLd) }}
      />
    </div>
  );
}
