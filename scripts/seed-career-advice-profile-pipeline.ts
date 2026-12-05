/**
 * One-off seed: Create the "Beyond the Facebook Feed" career advice article.
 * Run from chickenloop directory: npx tsx scripts/seed-career-advice-profile-pipeline.ts
 * Ensure an admin user exists and MONGODB_URI is set in .env.local.
 */
import 'dotenv/config';
import './loadEnvLocal';
import { requireDevMongoUri } from './lib/mongoEnv';
import connectDB from '../lib/db';
import User from '../models/User';
import CareerAdvice from '../models/CareerAdvice';

const TITLE =
  'Beyond the Facebook Feed: How to Build a Sustainable Career and a Constant Pipeline of Watersports Jobs';
const PICTURE = '/Kitesurfer.jpg';

const CONTENT_HTML = `
<p>If you ask ten different instructors how they landed their current season, you will likely get ten variations of the same story: a frantic scroll through a crowded Facebook group, a late-night message on Instagram, or a desperate text to a friend of a friend who worked at a center in Tarifa three years ago.</p>
<p>For a long time, this chaotic scramble was just &quot;part of the lifestyle.&quot; Chasing the wind means living fluidly, so it felt natural that finding work should be fluid, too. But as the watersports industry matures—growing more professional, safety-conscious, and structured—relying entirely on social media comment threads and unstructured DMs is becoming an exhausting way to manage a career.</p>
<p>If you want to move from frantically hunting for your next gig to having top international centers and school managers seek you out, it&apos;s time to rethink how you build your professional pipeline.</p>

<h2>The Hidden Friction of Traditional Job Hunting</h2>
<p>When school owners need to hire a new instructor or station manager, they aren&apos;t looking for the person who yells the loudest in a Facebook comment section. They are managing heavy operational risks, expensive gear fleets, and strict insurance compliance.</p>
<p>When they try to recruit through general channels, they run into massive friction:</p>
<ul>
  <li><strong>The Noise-to-Signal Ratio:</strong> A single post saying &quot;Looking for a kite instructor for July&quot; in a broad social media group will instantly trigger fifty comments of &quot;I&apos;m available!&quot;, forcing the manager to manually sift through unqualified profiles.</li>
  <li><strong>The Verification Headache:</strong> A generic CV or a social media message doesn&apos;t prove that an instructor&apos;s IKO or VDWS certification is active, that their First Aid is up to date, or that they actually know how to manage a crowd safely in high winds.</li>
  <li><strong>The LinkedIn Mismatch:</strong> While platforms like LinkedIn are brilliant for corporate careers, they miss the mark for outdoor sports. A school manager isn&apos;t looking for corporate buzzwords or multi-page executive summaries; they want to know your core certifications, languages spoken, and confirmed seasons worked.</li>
</ul>
<p>Relying on these scattered channels means you are constantly starting from scratch every six months, hoping you catch a recruiter&apos;s eye before your message gets buried.</p>

<h2>Shifting from Reactive Scrambling to a Career Pipeline</h2>
<p>Building a real career in watersports—whether you plan to transition from teaching to center management, join a high-end brand, or simply bounce smoothly between the European summer and the Southern Hemisphere winter—requires a shift in mindset. You need to treat your professional track record as an asset.</p>
<p>Here is how top-tier instructors maintain a steady pipeline of offers:</p>

<h3>1. Centralize Your Credentials</h3>
<p>School managers hate chasing paperwork. If an instructor can instantly present verified proof of their active certifications, powerboat licenses, and safety credentials, they immediately jump to the top of the pile. Centralizing your documents in one clean, professional place saves days of back-and-forth emails.</p>

<h3>2. Make Your Experience Verifiable</h3>
<p>Anyone can write &quot;2 years in Tarifa&quot; on a piece of paper. What separates an average applicant from a trusted professional is verifiable history. Having past center managers confirm your reliability, work ethic, and student safety record turns your past seasons into an ironclad reputation.</p>

<h3>3. Let the Work Come to You</h3>
<p>The most successful seasonal pros don&apos;t spend their off-seasons cold-messaging fifty different schools. They maintain a living, breathing professional profile where school owners who are actively searching for trusted talent can find them directly.</p>

<h2>The Smart Way to Stand Out</h2>
<p>You don&apos;t need to abandon the community spaces where the industry hangs out, but you do need a smarter infrastructure for your career.</p>
<p>Instead of getting lost in the endless scroll of generic forums or corporate networks, forward-thinking instructors are moving toward dedicated, niche-specific networks built exclusively for the watersports community. By putting your verified certifications, language proficiencies, and confirmed past jobs into a structured profile on a platform like Chickenloop, you eliminate the guesswork for recruiters.</p>
<p>When a school manager can see instantly that you are certified, insured, multilingual, and recommended by past managers, the hiring decision becomes effortless.</p>

<h2>Ready to Stop Scrolling?</h2>
<p>Stop rebuilding your CV from scratch every six months. <a href="/register">Create your free profile on Chickenloop</a> — upload your credentials and build a trusted track record that works for you even when you&apos;re out on the water.</p>
`.trim();

async function main() {
  requireDevMongoUri(); // fail closed unless MONGODB_URI targets chickenloop_dev
  await connectDB();

  const admin = await User.findOne({ role: 'admin' }).lean();
  if (!admin) {
    console.error('No admin user found. Create an admin first.');
    process.exit(1);
  }

  const existing = await CareerAdvice.findOne({ title: TITLE });
  if (existing) {
    existing.content = CONTENT_HTML;
    existing.picture = PICTURE;
    await existing.save();
    console.log('Updated existing article:', existing._id.toString());
    console.log('View at: /career-advice/' + existing._id.toString());
    process.exit(0);
  }

  const article = await CareerAdvice.create({
    title: TITLE,
    picture: PICTURE,
    content: CONTENT_HTML,
    author: admin._id,
    published: true,
  });

  console.log('Created career advice article:', article._id.toString());
  console.log('View at: /career-advice/' + article._id.toString());
  process.exit(0);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
