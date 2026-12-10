import crypto from 'crypto';
import { NextRequest, NextResponse } from 'next/server';
import jwt from 'jsonwebtoken';
import connectDB from '@/lib/db';
import User from '@/models/User';
import { sendEmail, EmailCategory } from '@/lib/email';
import { getBaseUrlForAuthEmails } from '@/lib/baseUrlForAuthEmails';
import {
  clientIpFromRequest,
  enforcePasswordResetRateLimit,
} from '@/lib/passwordResetRateLimit';

const JWT_SECRET = process.env.JWT_SECRET || 'your-secret-key-change-in-production';

const GENERIC_SUCCESS = {
  message:
    'If an account exists with that email, a password reset link has been sent.',
};

function genericSuccessResponse(): NextResponse {
  return NextResponse.json(GENERIC_SUCCESS, { status: 200 });
}

// POST - Request password reset email
export async function POST(request: NextRequest) {
  try {
    const { email } = await request.json();

    if (!email || typeof email !== 'string') {
      return NextResponse.json(
        { error: 'Email is required' },
        { status: 400 },
      );
    }

    const emailNormalized = email.trim().toLowerCase();
    // NextRequest.ip is present on some Vercel/Next runtimes but not in all type defs.
    const platformIp =
      typeof (request as { ip?: unknown }).ip === 'string'
        ? ((request as { ip?: string }).ip ?? null)
        : null;
    const ip = clientIpFromRequest(request.headers, { platformIp });

    // Hard rate limit before user lookup — indistinguishable responses.
    const rate = await enforcePasswordResetRateLimit({
      ip,
      emailNormalized,
    });
    if (!rate.allowed) {
      // storage_unavailable and rate_limited both fail closed on sends.
      return genericSuccessResponse();
    }

    await connectDB();

    const user = await User.findOne({ email: emailNormalized })
      .select('_id email name')
      .lean();

    const baseUrl = getBaseUrlForAuthEmails();

    if (user) {
      try {
        // Cryptographically random jti — stable for this logical request.
        const passwordResetJti = crypto.randomUUID();

        const resetToken = jwt.sign(
          {
            userId: String(user._id),
            purpose: 'password_reset',
            jti: passwordResetJti,
          },
          JWT_SECRET,
          { expiresIn: '1h' },
        );
        const resetUrl = `${baseUrl}/reset-password?token=${encodeURIComponent(resetToken)}`;

        const result = await sendEmail({
          to: user.email,
          subject: 'Reset your ChickenLoop password',
          html: `
          <p>Hi ${user.name || 'there'},</p>
          <p>You requested a password reset for your ChickenLoop account.</p>
          <p><a href="${resetUrl}">Click here to reset your password</a></p>
          <p>This link expires in 1 hour. If you didn't request this, you can safely ignore this email.</p>
        `,
          text: `Hi ${user.name || 'there'},\n\nYou requested a password reset for your ChickenLoop account.\n\nReset your password: ${resetUrl}\n\nThis link expires in 1 hour. If you didn't request this, you can safely ignore this email.`,
          category: EmailCategory.CRITICAL_TRANSACTIONAL,
          eventType: 'password_reset',
          userId: String(user._id),
          passwordResetJti,
        });

        if (!result.success) {
          // Do not log jti or reset token. Same generic response as unknown email.
          console.error('[forgot-password] Email send failed:', result.error);
        }
      } catch (sendPathError: unknown) {
        console.error(
          '[forgot-password] Account-dependent send path failed:',
          sendPathError instanceof Error
            ? sendPathError.message
            : sendPathError,
        );
      }
    }

    return genericSuccessResponse();
  } catch (error: unknown) {
    const errorMessage =
      error instanceof Error ? error.message : 'Unknown error';
    // Shared infrastructure failures (parse/DB) — log for ops; do not vary
    // by whether a matching account exists for the submitted email.
    console.error('[forgot-password] Error:', errorMessage);
    return NextResponse.json(
      { error: 'Internal server error' },
      { status: 500 },
    );
  }
}
