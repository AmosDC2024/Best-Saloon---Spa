import { NextRequest, NextResponse } from 'next/server';
import { getAdminFirestore, verifyAdminPermission } from '@/lib/firebaseAdmin';

export const dynamic = 'force-dynamic';

/**
 * POST /api/booking/update-status
 *
 * Allows administrators with 'manage:bookings' permission to update a booking's
 * status to 'confirmed' or 'completed'.
 *
 * This endpoint intentionally accepts ONLY status transitions — it does not
 * accept or apply any financial, payment, or booking ownership fields.
 *
 * Auth: Verified administrator with 'manage:bookings' permission
 *       (with revoked-token checking enabled).
 */

const PERMITTED_STATUSES = ['confirmed', 'completed'] as const;
type PermittedStatus = (typeof PERMITTED_STATUSES)[number];

export async function POST(req: NextRequest) {
  // 1. Authenticate and authorize: require manage:bookings, check for revoked tokens
  try {
    await verifyAdminPermission(req, 'manage:bookings', true);
  } catch (authError: any) {
    return NextResponse.json(
      {
        error:
          authError.message ||
          'Administrator permission (manage:bookings) required to update booking status.',
        code: authError.code || 'UNAUTHORIZED',
      },
      { status: authError.status || 401 }
    );
  }

  // 2. Parse and validate request body
  let body: { bookingId?: string; status?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
      { status: 400 }
    );
  }

  const { bookingId, status } = body;

  if (!bookingId || typeof bookingId !== 'string') {
    return NextResponse.json(
      { error: 'Missing required field: bookingId.', code: 'MISSING_FIELDS' },
      { status: 400 }
    );
  }

  if (!status || !PERMITTED_STATUSES.includes(status as PermittedStatus)) {
    return NextResponse.json(
      {
        error: `Invalid status "${status}". Only the following transitions are permitted via this endpoint: ${PERMITTED_STATUSES.join(', ')}.`,
        code: 'INVALID_STATUS',
      },
      { status: 400 }
    );
  }

  const db = getAdminFirestore();

  // 3. Validate the booking exists and the transition is appropriate
  try {
    const bookingRef = db.collection('bookings').doc(bookingId);
    const bookingSnap = await bookingRef.get();

    if (!bookingSnap.exists) {
      return NextResponse.json(
        { error: 'Booking not found.', code: 'NOT_FOUND' },
        { status: 404 }
      );
    }

    const bookingData = bookingSnap.data()!;

    // Guard: cannot update a cancelled booking
    if (bookingData.status === 'cancelled') {
      return NextResponse.json(
        {
          error: 'Cannot update status of a cancelled booking.',
          code: 'BOOKING_CANCELLED',
        },
        { status: 409 }
      );
    }

    // Guard: 'confirmed' is only valid from 'pending'
    if (status === 'confirmed' && bookingData.status !== 'pending') {
      return NextResponse.json(
        {
          error: `Cannot confirm a booking with status "${bookingData.status}". Only pending bookings can be confirmed.`,
          code: 'INVALID_TRANSITION',
        },
        { status: 409 }
      );
    }

    // Guard: 'completed' is only valid from 'confirmed'
    if (status === 'completed' && bookingData.status !== 'confirmed') {
      return NextResponse.json(
        {
          error: `Cannot mark a booking as completed when its status is "${bookingData.status}". Only confirmed bookings can be completed.`,
          code: 'INVALID_TRANSITION',
        },
        { status: 409 }
      );
    }

    // 4. Apply only the allowed status fields — no financial or ownership fields touched
    const updates: Record<string, unknown> = { status };

    // Clear pending reschedule flags when confirming an appointment
    if (status === 'confirmed') {
      updates.rescheduleAccepted = false;
      updates.rescheduleDeclined = false;
    }

    await bookingRef.update(updates);

    return NextResponse.json({
      success: true,
      bookingId,
      status,
      message: `Booking ${status === 'confirmed' ? 'confirmed' : 'marked as completed'} successfully.`,
    });
  } catch (error: any) {
    console.error('Error updating booking status:', error);
    return NextResponse.json(
      {
        error: error.message || 'Failed to update booking status.',
        code: 'UPDATE_ERROR',
      },
      { status: 500 }
    );
  }
}
