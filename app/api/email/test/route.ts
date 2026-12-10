import { NextRequest, NextResponse } from 'next/server';
import { sendTestEmail, isEmailConfigured } from '@/lib/email';
import { requireRole } from '@/lib/auth';

function isProductionRuntime(): boolean {
  return (
    process.env.NODE_ENV === 'production' ||
    process.env.VERCEL_ENV === 'production'
  );
}

/**
 * POST /api/email/test
 * Send a test email to verify email configuration.
 * Admin-only. Disabled in production to avoid broadening access.
 */
export async function POST(request: NextRequest) {
  try {
    if (isProductionRuntime()) {
      return NextResponse.json(
        { error: 'Test email endpoint is disabled in production' },
        { status: 404 },
      );
    }

    await requireRole(request, ['admin']);

    const { email } = await request.json();

    if (!email) {
      return NextResponse.json(
        { error: 'Email address is required' },
        { status: 400 },
      );
    }

    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
    if (!emailRegex.test(email)) {
      return NextResponse.json(
        { error: 'Invalid email address format' },
        { status: 400 },
      );
    }

    if (!isEmailConfigured()) {
      return NextResponse.json(
        {
          error:
            'Email service is not configured. Please set RESEND_API_KEY in your environment variables.',
          configured: false,
        },
        { status: 503 },
      );
    }

    const result = await sendTestEmail(email);

    if (!result.success) {
      return NextResponse.json(
        {
          error: result.error || 'Failed to send test email',
          configured: true,
        },
        { status: 500 },
      );
    }

    return NextResponse.json(
      {
        message: 'Test email sent successfully',
        messageId: result.messageId,
        configured: true,
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    if (errorMessage === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (errorMessage === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    console.error('[API /email/test] Error:', error);
    return NextResponse.json(
      { error: errorMessage || 'Internal server error' },
      { status: 500 },
    );
  }
}

/**
 * GET /api/email/test
 * Check if email service is configured. Admin-only. Disabled in production.
 */
export async function GET(request: NextRequest) {
  try {
    if (isProductionRuntime()) {
      return NextResponse.json(
        { error: 'Test email endpoint is disabled in production' },
        { status: 404 },
      );
    }

    await requireRole(request, ['admin']);

    const configured = isEmailConfigured();

    return NextResponse.json(
      {
        configured,
        message: configured
          ? 'Email service is configured and ready to use'
          : 'Email service is not configured. Please set RESEND_API_KEY in your environment variables.',
      },
      { status: 200 },
    );
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';

    if (errorMessage === 'Unauthorized') {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }
    if (errorMessage === 'Forbidden') {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    return NextResponse.json(
      { error: errorMessage || 'Internal server error' },
      { status: 500 },
    );
  }
}
