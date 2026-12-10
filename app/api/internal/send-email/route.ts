import { NextRequest, NextResponse } from 'next/server';
import {
  sendEmail,
  EmailCategory,
  type SendEmailOptions,
} from '@/lib/email';
import { rejectUnlessInternalAuthorized } from '@/lib/internalApiAuth';

/**
 * Allowlist for HTTP-triggered internal sends (`sendEmailAsync` callers).
 * Password-reset / critical reserve must go through direct server-side
 * `sendEmail()` (forgot-password route), never this HTTP endpoint.
 */
const INTERNAL_HTTP_ALLOWLIST: ReadonlyArray<{
  category: EmailCategory;
  eventTypes: ReadonlySet<string>;
}> = [
  {
    category: EmailCategory.IMPORTANT_TRANSACTIONAL,
    eventTypes: new Set([
      'candidate_applied',
      'recruiter_contacted',
      'user_welcome',
      'status_changed',
    ]),
  },
];

function isAllowedInternalHttpSend(
  category: EmailCategory,
  eventType: string,
): boolean {
  if (category === EmailCategory.CRITICAL_TRANSACTIONAL) {
    return false;
  }
  if (eventType === 'password_reset') {
    return false;
  }
  return INTERNAL_HTTP_ALLOWLIST.some(
    (entry) =>
      entry.category === category && entry.eventTypes.has(eventType),
  );
}

/**
 * Internal endpoint for sending emails asynchronously.
 * Called via fire-and-forget fetch() from API routes / sendEmailAsync.
 *
 * Auth: Bearer INTERNAL_API_SECRET (or CRON_SECRET). Production fails closed
 * if neither secret is configured. Never trusts client-supplied quota class
 * or critical category/event combinations.
 */
export async function POST(request: NextRequest) {
  const unauthorized = rejectUnlessInternalAuthorized(request);
  if (unauthorized) {
    return unauthorized;
  }

  try {
    const body = (await request.json()) as Partial<SendEmailOptions> & {
      explicitQuotaClass?: unknown;
    };

    if (!body.to || !body.subject || !body.category || !body.eventType) {
      return NextResponse.json(
        { error: 'Missing required fields: to, subject, category, eventType' },
        { status: 400 },
      );
    }

    if (
      typeof body.eventType !== 'string' ||
      body.eventType.trim().length === 0 ||
      body.eventType.length > 128
    ) {
      return NextResponse.json(
        { error: 'Invalid eventType' },
        { status: 400 },
      );
    }

    const category = body.category;
    const eventType = body.eventType.trim();

    if (!Object.values(EmailCategory).includes(category)) {
      return NextResponse.json(
        { error: 'Invalid email category' },
        { status: 400 },
      );
    }

    if (!isAllowedInternalHttpSend(category, eventType)) {
      return NextResponse.json(
        { error: 'Category/eventType not permitted on internal send-email' },
        { status: 400 },
      );
    }

    // Strip any caller-supplied quota class — never self-assign campaign/critical.
    const {
      explicitQuotaClass: _ignoredQuotaClass,
      ...safeFields
    } = body;

    const emailData: SendEmailOptions = {
      ...(safeFields as SendEmailOptions),
      to: body.to,
      subject: body.subject,
      category,
      eventType,
    };

    const result = await sendEmail(emailData);

    if (result.success) {
      return NextResponse.json(
        {
          success: true,
          messageId: result.messageId,
        },
        { status: 200 },
      );
    }

    console.error('[Internal Send Email] Failed to send email:', {
      to: emailData.to,
      category: emailData.category,
      eventType: emailData.eventType,
      error: result.error,
    });

    return NextResponse.json(
      {
        success: false,
        error: result.error,
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    console.error('[Internal Send Email] Error processing request:', error);

    return NextResponse.json(
      {
        success: false,
        error: errorMessage,
      },
      { status: 200 },
    );
  }
}
