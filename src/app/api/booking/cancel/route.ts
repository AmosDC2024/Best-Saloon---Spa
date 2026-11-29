import { NextRequest, NextResponse } from 'next/server';
import { getAdminFirestore, verifyAdminPermission } from '@/lib/firebaseAdmin';

export const dynamic = 'force-dynamic';

/**
 * Generates a deterministic slot document ID.
 * Must match the logic in reserve-slot/route.ts.
 */
function getSlotId(date: string, time: string): string {
  const normalizedTime = time.trim().replace(/[:\s]+/g, '-').toUpperCase();
  return `${date.trim()}_${normalizedTime}`;
}

/**
 * Server-side booking cancellation endpoint.
 *
 * Atomically:
 * 1. Sets the booking status to "cancelled".
 * 2. Releases the associated slot (only if it belongs to this booking).
 *
 * Accepts: POST { bookingId }
 * Auth: Verified administrator with 'manage:bookings' permission (with revoked-token checking).
 */
export async function POST(req: NextRequest) {
  // 1. Authenticate and authorize admin with 'manage:bookings' permission
  try {
    await verifyAdminPermission(req, 'manage:bookings', true);
  } catch (authError: any) {
    return NextResponse.json(
      {
        error: authError.message || 'Administrator permission (manage:bookings) required to cancel appointments.',
        code: authError.code || 'UNAUTHORIZED',
      },
      { status: authError.status || 401 }
    );
  }

  // 2. Parse request body
  let body: { bookingId?: string };
  try {
    body = await req.json();
  } catch {
    return NextResponse.json(
      { error: 'Invalid JSON request body.', code: 'INVALID_REQUEST' },
      { status: 400 }
    );
  }

  const { bookingId } = body;
  if (!bookingId || typeof bookingId !== 'string') {
    return NextResponse.json(
      { error: 'Missing required field: bookingId.', code: 'MISSING_FIELDS' },
      { status: 400 }
    );
  }

  const db = getAdminFirestore();

  // 3. Atomic transaction: cancel booking + release slot
  // IMPORTANT: All reads must precede all writes in a Firestore transaction.
  // Pattern: read bookingRef → read slotRef (if applicable) → write bookingRef → write/delete slotRef.
  try {
    const result = await db.runTransaction(async (transaction) => {
      const bookingRef = db.collection('bookings').doc(bookingId);

      // ── READ PHASE ──────────────────────────────────────────────────────────
      const bookingSnap = await transaction.get(bookingRef);

      if (!bookingSnap.exists) {
        throw Object.assign(new Error('Booking not found.'), {
          code: 'NOT_FOUND',
          httpStatus: 404,
        });
      }

      const bookingData = bookingSnap.data()!;

      // Already cancelled — idempotent; return early before any reads/writes
      if (bookingData.status === 'cancelled') {
        return { alreadyCancelled: true, slotReleased: false };
      }

      // Determine the associated slot reference now (before any writes)
      const date = bookingData.date as string | undefined;
      const time = bookingData.time as string | undefined;

      let slotRef: FirebaseFirestore.DocumentReference | null = null;
      let slotSnap: FirebaseFirestore.DocumentSnapshot | null = null;
      let slotBelongsToBooking = false;

      if (date && time) {
        const slotId = getSlotId(date, time);
        slotRef = db.collection('slots').doc(slotId);
        slotSnap = await transaction.get(slotRef);

        if (slotSnap.exists) {
          const slotData = slotSnap.data()!;
          slotBelongsToBooking =
            slotData.userId === bookingData.userId ||
            (!!bookingData.paymentReference &&
              slotData.paystackReference === bookingData.paymentReference);
        }
      }

      // ── WRITE PHASE ─────────────────────────────────────────────────────────
      // Update booking status to cancelled
      transaction.update(bookingRef, {
        status: 'cancelled',
        rescheduleAccepted: false,
        rescheduleDeclined: false,
      });

      // Release the associated slot only if it belongs to this booking/user
      let slotReleased = false;
      if (slotRef && slotSnap?.exists && slotBelongsToBooking) {
        transaction.delete(slotRef);
        slotReleased = true;
      }

      return { alreadyCancelled: false, slotReleased };
    });

    return NextResponse.json({
      success: true,
      alreadyCancelled: result.alreadyCancelled,
      slotReleased: result.slotReleased,
      message: result.alreadyCancelled
        ? 'Booking was already cancelled.'
        : result.slotReleased
          ? 'Booking cancelled and appointment slot released.'
          : 'Booking cancelled.',
    });
  } catch (error: any) {
    if (error.code === 'NOT_FOUND') {
      return NextResponse.json(
        { error: error.message, code: error.code },
        { status: error.httpStatus || 404 }
      );
    }

    console.error('Error cancelling booking:', error);
    return NextResponse.json(
      { error: error.message || 'Failed to cancel booking.', code: 'TRANSACTION_ERROR' },
      { status: 500 }
    );
  }
}

