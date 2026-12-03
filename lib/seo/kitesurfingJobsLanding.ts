import { getSiteUrl } from '@/lib/siteUrl';
import { kitesurfingJobsLandingAbsoluteUrl } from '@/lib/seo/jobsListingCanonical';

export const KITESURFING_JOBS_META = {
  title: 'Kitesurfing Jobs | Chickenloop',
  description:
    'Find kitesurfing jobs and instructor vacancies worldwide. Browse live openings, learn what schools look for, and apply through Chickenloop.',
} as const;

export type KitesurfingFaqItem = {
  question: string;
  answer: string;
};

export const KITESURFING_JOBS_FAQS: KitesurfingFaqItem[] = [
  {
    question: 'What qualifications do I need to work as a kitesurfing instructor?',
    answer:
      'Most schools ask for a recognised instructor certification from bodies such as IKO, VDWS or an equivalent national federation, plus a valid first-aid certificate. Exact requirements vary by country and employer, so always check the job listing.',
  },
  {
    question: 'Where can I find kitesurfing instructor jobs?',
    answer:
      'Chickenloop lists live kitesurfing and kiteboarding roles from schools and employers worldwide. You can browse openings on this page, filter all jobs by activity, or create a job seeker profile so recruiters can find you.',
  },
  {
    question: 'Are seasonal kitesurfing jobs available?',
    answer:
      'Yes. Many kitesurfing schools hire for peak wind seasons and shorter contracts abroad. Listings on Chickenloop often state contract length, start dates and whether accommodation is included.',
  },
  {
    question: 'Can I work abroad as a kitesurfing instructor?',
    answer:
      'International instructor roles are common. You will usually need the right to work in that country, suitable insurance, and certificates recognised by the local school. Job posts and employer profiles on Chickenloop describe location and eligibility where provided.',
  },
  {
    question: 'What languages do kitesurfing schools look for?',
    answer:
      'English is widely useful. Depending on the destination, schools may also ask for Spanish, Portuguese, German, French, Italian or other local languages so instructors can teach mixed guest groups safely.',
  },
];

export const KITESURFING_DESTINATION_LINKS = [
  {
    href: '/insights/kitesurfing-jobs-by-country',
    label: 'Kitesurfing instructor jobs by country',
  },
  {
    href: '/insights/watersports-jobs-in-spain',
    label: 'Watersports jobs in Spain',
  },
  {
    href: '/insights/watersports-jobs-in-greece',
    label: 'Watersports jobs in Greece',
  },
  {
    href: '/insights/watersports-jobs-in-italy',
    label: 'Watersports jobs in Italy',
  },
] as const;

export function buildKitesurfingJobsBreadcrumbJsonLd() {
  const pageUrl = kitesurfingJobsLandingAbsoluteUrl();
  const siteUrl = getSiteUrl();
  return {
    '@context': 'https://schema.org',
    '@type': 'BreadcrumbList',
    itemListElement: [
      {
        '@type': 'ListItem',
        position: 1,
        name: 'Home',
        item: `${siteUrl}/en`,
      },
      {
        '@type': 'ListItem',
        position: 2,
        name: 'Jobs',
        item: `${siteUrl}/en/jobs`,
      },
      {
        '@type': 'ListItem',
        position: 3,
        name: 'Kitesurfing Jobs',
        item: pageUrl,
      },
    ],
  };
}

export function buildKitesurfingJobsFaqJsonLd() {
  return {
    '@context': 'https://schema.org',
    '@type': 'FAQPage',
    mainEntity: KITESURFING_JOBS_FAQS.map((faq) => ({
      '@type': 'Question',
      name: faq.question,
      acceptedAnswer: {
        '@type': 'Answer',
        text: faq.answer,
      },
    })),
  };
}
