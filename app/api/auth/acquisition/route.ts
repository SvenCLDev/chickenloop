import { NextRequest, NextResponse } from 'next/server';
import connectDB from '@/lib/db';
import User from '@/models/User';
import { verifyAuthIncludingNextAuth } from '@/lib/auth';
import {
  acquisitionAbsentFilter,
  acquisitionForUserCreate,
  isAcquisitionUserIdAllowed,
  parseAcquisitionPayload,
} from '@/lib/acquisition';

/**
 * POST /api/auth/acquisition
 * Attach first-touch acquisition to the authenticated user only if absent.
 */
export async function POST(request: NextRequest) {
  try {
    const auth = await verifyAuthIncludingNextAuth(request);
    if (!auth?.userId) {
      return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
    }

    const body = await request.json().catch(() => null);
    const payload = parseAcquisitionPayload(body);
    if (!payload) {
      return NextResponse.json({ error: 'Invalid acquisition payload' }, { status: 400 });
    }

    // Optional client-supplied userId must match the authenticated user
    const bodyUserId =
      body && typeof body === 'object' && 'userId' in body
        ? (body as { userId: unknown }).userId
        : undefined;
    if (!isAcquisitionUserIdAllowed(bodyUserId, auth.userId)) {
      return NextResponse.json({ error: 'Forbidden' }, { status: 403 });
    }

    await connectDB();

    const result = await User.updateOne(
      acquisitionAbsentFilter(auth.userId),
      { $set: { acquisition: acquisitionForUserCreate(payload) } }
    );

    if (result.matchedCount === 0) {
      // Already has attribution, or user missing
      const exists = await User.exists({ _id: auth.userId });
      if (!exists) {
        return NextResponse.json({ error: 'Not found' }, { status: 404 });
      }
      return NextResponse.json(
        { message: 'Acquisition already set', attached: false },
        { status: 200 }
      );
    }

    return NextResponse.json({ message: 'Acquisition attached', attached: true }, { status: 200 });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : 'Unknown error';
    console.error('[auth/acquisition]', error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
