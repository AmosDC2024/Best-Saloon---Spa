import { NextRequest, NextResponse } from 'next/server';
import { getAdminFirestore, getAdminAuth, verifyAuthToken } from '@/lib/firebaseAdmin';
import { type AuthorizedAdminRecord } from '@/lib/adminRoles';

export const dynamic = 'force-dynamic';

export async function POST(req: NextRequest) {
  // 1. Authenticate caller using their Firebase Auth ID token
  let authUser;
  try {
    authUser = await verifyAuthToken(req, false);
  } catch (authError: any) {
    return NextResponse.json(
      {
        error: authError.message || 'Authentication token required to activate invitation.',
        code: authError.code || 'UNAUTHORIZED',
      },
      { status: authError.status || 401 }
    );
  }

  // 2. Validate Firebase ID token email_verified claim
  if (!authUser.token.email_verified) {
    return NextResponse.json(
      {
        error: 'Email verification is required before activating administrator access. Please verify your email first.',
        code: 'EMAIL_NOT_VERIFIED',
      },
      { status: 403 }
    );
  }

  const tokenEmail = authUser.email?.toLowerCase().trim();
  if (!tokenEmail) {
    return NextResponse.json(
      {
        error: 'ID token does not contain a valid email address.',
        code: 'INVALID_TOKEN_EMAIL',
      },
      { status: 400 }
    );
  }

  // 3. Live Firebase Auth user record verification
  let liveUser;
  try {
    const adminAuth = getAdminAuth();
    liveUser = await adminAuth.getUser(authUser.uid);
  } catch (userErr: any) {
    console.error('Failed to retrieve live Firebase Auth user record:', userErr);
    return NextResponse.json(
      {
        error: 'Failed to verify account record in Firebase Authentication.',
        code: 'AUTH_LOOKUP_FAILED',
      },
      { status: 500 }
    );
  }

  if (!liveUser.emailVerified) {
    return NextResponse.json(
      {
        error: 'Live Firebase Auth record indicates email is not verified.',
        code: 'EMAIL_NOT_VERIFIED_LIVE',
      },
      { status: 403 }
    );
  }

  const liveEmail = liveUser.email?.toLowerCase().trim();
  if (!liveEmail) {
    return NextResponse.json(
      {
        error: 'Live Firebase Auth record has no associated email address.',
        code: 'NO_LIVE_EMAIL',
      },
      { status: 400 }
    );
  }

  // 4. Three-way email identity matching
  if (tokenEmail !== liveEmail) {
    return NextResponse.json(
      {
        error: 'Security verification failed: Token email does not match live account email.',
        code: 'EMAIL_IDENTITY_MISMATCH',
      },
      { status: 403 }
    );
  }

  const db = getAdminFirestore();
  const invitationRef = db.collection('authorized_admins').doc(liveEmail);
  const userRef = db.collection('users').doc(liveUser.uid);
  const auditLogsRef = db.collection('admin_audit_logs');
  const now = Date.now();

  let assignedRole = '';

  // 5. Transactional activation with strict status, expiration, and UID checks
  try {
    await db.runTransaction(async (transaction) => {
      const inviteDoc = await transaction.get(invitationRef);

      if (!inviteDoc.exists) {
        const err: any = new Error(`No administrator invitation found for ${liveEmail}.`);
        err.code = 'INVITATION_NOT_FOUND';
        err.status = 404;
        throw err;
      }

      const data = inviteDoc.data() as AuthorizedAdminRecord;

      // In activation, explicitly reject status === 'revoked' with HTTP 403
      // before the general status !== 'invited' check (which returns HTTP 409).
      if (data.status === 'revoked') {
        const err: any = new Error('This administrator invitation has been revoked and cannot be activated.');
        err.code = 'INVITATION_REVOKED';
        err.status = 403;
        throw err;
      }

      if (data.status !== 'invited') {
        const err: any = new Error(`Cannot activate account with status "${data.status}". Only pending invitations can be activated.`);
        err.code = 'INVALID_INVITATION_STATUS';
        err.status = 409;
        throw err;
      }

      // Expiration check: apply Number.isFinite inside the transaction
      if (
        data.expiresAt === undefined ||
        data.expiresAt === null ||
        !Number.isFinite(data.expiresAt) ||
        data.expiresAt <= now
      ) {
        const err: any = new Error('This administrator invitation has expired. Please request a new invitation from an administrator.');
        err.code = 'INVITATION_EXPIRED';
        err.status = 410;
        throw err;
      }

      // UID collision protection: verify linkedUid is either null or matches authenticated UID
      if (data.linkedUid && data.linkedUid !== liveUser.uid) {
        const err: any = new Error('This invitation is already bound to a different Firebase account.');
        err.code = 'UID_COLLISION';
        err.status = 403;
        throw err;
      }

      assignedRole = data.role;

      // Atomic update of invitation record to active status with linked UID
      transaction.update(invitationRef, {
        status: 'active',
        linkedUid: liveUser.uid,
        activatedAt: now,
        updatedAt: now,
      });

      // Synchronize role in users collection
      transaction.set(
        userRef,
        {
          role: 'admin',
          email: liveEmail,
          updatedAt: now,
        },
        { merge: true }
      );

      // Record audit log entry
      const auditDoc = auditLogsRef.doc();
      transaction.set(auditDoc, {
        action: 'activate_invite',
        email: liveEmail,
        uid: liveUser.uid,
        role: assignedRole,
        timestamp: now,
      });
    });

    return NextResponse.json({
      success: true,
      message: 'Administrator account successfully activated.',
      email: liveEmail,
      role: assignedRole,
    });
  } catch (txError: any) {
    console.error('Error during invitation activation transaction:', txError);
    return NextResponse.json(
      {
        error: txError.message || 'An error occurred while activating the invitation.',
        code: txError.code || 'ACTIVATION_ERROR',
      },
      { status: txError.status || 500 }
    );
  }
}
