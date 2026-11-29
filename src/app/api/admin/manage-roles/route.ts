import { NextRequest, NextResponse } from 'next/server';
import { getAdminFirestore, getAdminAuth, verifyAdminPermission } from '@/lib/firebaseAdmin';
import {
  type AdminRole,
  type AuthorizedAdminRecord,
  isValidRole,
  canAssignRole,
  canManageTargetAdmin,
  SUPERADMIN_EMAIL,
} from '@/lib/adminRoles';
import { sendEmail, FROM_ADMIN, APP_URL } from '@/lib/email';

export const dynamic = 'force-dynamic';

function isValidEmail(email: string): boolean {
  return /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email);
}

export async function POST(req: NextRequest) {
  // 1. Authoritatively verify caller has 'manage:roles' permission with token revocation checking
  let caller;
  try {
    caller = await verifyAdminPermission(req, 'manage:roles', true);
  } catch (authError: any) {
    return NextResponse.json(
      {
        error: authError.message || 'Administrative role management permission required.',
        code: authError.code || 'FORBIDDEN',
      },
      { status: authError.status || 403 }
    );
  }

  try {
    const body = await req.json();
    const { action, email, role: newRole } = body || {};

    if (!action || typeof action !== 'string') {
      return NextResponse.json(
        { error: 'Missing or invalid "action" field.', code: 'INVALID_REQUEST' },
        { status: 400 }
      );
    }

    if (!email || typeof email !== 'string' || !isValidEmail(email.trim())) {
      return NextResponse.json(
        { error: 'Valid "email" address is required.', code: 'INVALID_EMAIL' },
        { status: 400 }
      );
    }

    const targetEmail = email.toLowerCase().trim();
    const db = getAdminFirestore();
    const adminRef = db.collection('authorized_admins').doc(targetEmail);
    const auditLogsRef = db.collection('admin_audit_logs');
    const callerEmail = caller.authUser.email?.toLowerCase().trim() || 'unknown';
    const callerUid = caller.authUser.uid;

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: INVITE
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'invite') {
      if (!newRole || !isValidRole(newRole)) {
        return NextResponse.json(
          { error: `Invalid role "${newRole}". Valid roles: superadmin, business_admin, full_admin, booking_manager, receptionist, content_manager`, code: 'INVALID_ROLE' },
          { status: 400 }
        );
      }

      // Validate caller role assignment hierarchy
      if (!canAssignRole(caller.role, newRole)) {
        return NextResponse.json(
          {
            error: `Your role (${caller.role}) is not permitted to assign the "${newRole}" role.`,
            code: 'CANNOT_ASSIGN_ROLE',
          },
          { status: 403 }
        );
      }

      if (targetEmail === SUPERADMIN_EMAIL) {
        return NextResponse.json(
          { error: 'Cannot issue an invitation for the primary Superadmin email.', code: 'IMMUTABLE_ACCOUNT' },
          { status: 403 }
        );
      }

      const now = Date.now();
      const expiresAt = now + 48 * 60 * 60 * 1000; // Strict 48 hours

      let emailDeliverySuccess = false;

      // Atomic check and creation in Firestore transaction
      await db.runTransaction(async (transaction) => {
        const existingDoc = await transaction.get(adminRef);

        if (existingDoc.exists) {
          const data = existingDoc.data() as AuthorizedAdminRecord;
          if (data.status === 'active') {
            const err: any = new Error('An active administrator account already exists for this email.');
            err.code = 'ALREADY_ACTIVE';
            err.status = 409;
            throw err;
          }
          if (data.status === 'suspended') {
            const err: any = new Error('This account is suspended. Reactivate the existing account instead of re-inviting.');
            err.code = 'ALREADY_SUSPENDED';
            err.status = 409;
            throw err;
          }
          if (data.status === 'invited') {
            const err: any = new Error('An invitation is already pending for this email. Use resend to refresh the invite.');
            err.code = 'INVITATION_PENDING';
            err.status = 409;
            throw err;
          }
        }

        const newAdminRecord: AuthorizedAdminRecord = {
          email: targetEmail,
          role: newRole,
          status: 'invited',
          linkedUid: null,
          isImmutable: false,
          invitedBy: callerEmail,
          invitedAt: now,
          expiresAt,
          updatedAt: now,
        };

        transaction.set(adminRef, newAdminRecord, { merge: true });

        // Record audit log
        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'invite',
          targetEmail,
          targetRole: newRole,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      // SMTP delivery strictly AFTER database commit
      const activateUrl = `${APP_URL}/auth/activate?email=${encodeURIComponent(targetEmail)}`;
      try {
        const emailResult = await sendEmail({
          from: FROM_ADMIN,
          to: [targetEmail],
          subject: 'Administrator Invitation &bull; Best Creative Hub',
          html: `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
              <h1 style="color: #f59e0b;">Staff Administrator Invitation</h1>
              <p>Hello,</p>
              <p>You have been invited by <strong>${callerEmail}</strong> to join the Best Creative Hub administration team with the role of <strong>${newRole.replace('_', ' ').toUpperCase()}</strong>.</p>
              <div style="margin: 30px 0; text-align: center;">
                <a href="${activateUrl}" style="background-color: #f59e0b; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">
                  Activate Administrator Account
                </a>
              </div>
              <p style="color: #6b7280; font-size: 14px;">This invitation link will expire in <strong>48 hours</strong>.</p>
              <p style="color: #9ca3af; font-size: 12px;">If you did not expect this invitation, please ignore this email.</p>
            </div>
          `,
        });
        emailDeliverySuccess = emailResult.success;
      } catch (emailErr) {
        console.error('Failed to send invitation email after DB commit:', emailErr);
      }

      return NextResponse.json({
        success: true,
        message: `Invitation successfully created for ${targetEmail}.`,
        email: targetEmail,
        role: newRole,
        expiresAt,
        emailDelivered: emailDeliverySuccess,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: RESEND
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'resend') {
      const now = Date.now();
      const expiresAt = now + 48 * 60 * 60 * 1000;
      let targetRole: AdminRole = 'receptionist';
      let emailDeliverySuccess = false;

      await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(adminRef);

        if (!doc.exists) {
          const err: any = new Error(`No administrator record found for ${targetEmail}.`);
          err.code = 'NOT_FOUND';
          err.status = 404;
          throw err;
        }

        const data = doc.data() as AuthorizedAdminRecord;
        targetRole = data.role;

        // Requirement: Resend must only be permitted when status === 'invited'.
        // Explicitly reject revoked with 403 and other states with 400.
        if (data.status === 'revoked') {
          const err: any = new Error('Cannot resend invitation for a revoked administrator account.');
          err.code = 'ACCOUNT_REVOKED';
          err.status = 403;
          throw err;
        }

        if (data.status !== 'invited') {
          const err: any = new Error(`Cannot resend invitation for account with status "${data.status}". Only pending invitations can be resent.`);
          err.code = 'INVALID_STATUS';
          err.status = 400;
          throw err;
        }

        const manageCheck = canManageTargetAdmin(
          { role: caller.role, email: callerEmail },
          { role: data.role, email: targetEmail, isImmutable: data.isImmutable }
        );
        if (!manageCheck.allowed) {
          const err: any = new Error(manageCheck.reason || 'Not permitted to manage this invitation.');
          err.code = 'FORBIDDEN';
          err.status = 403;
          throw err;
        }

        transaction.update(adminRef, {
          expiresAt,
          updatedAt: now,
          invitedBy: callerEmail,
        });

        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'resend_invite',
          targetEmail,
          targetRole,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      // SMTP delivery strictly AFTER database commit
      const activateUrl = `${APP_URL}/auth/activate?email=${encodeURIComponent(targetEmail)}`;
      try {
        const emailResult = await sendEmail({
          from: FROM_ADMIN,
          to: [targetEmail],
          subject: 'Administrator Invitation Reminder &bull; Best Creative Hub',
          html: `
            <div style="font-family: sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; border: 1px solid #eee; border-radius: 10px;">
              <h1 style="color: #f59e0b;">Staff Administrator Invitation</h1>
              <p>Hello,</p>
              <p>Your invitation to join the Best Creative Hub administration team as <strong>${targetRole.replace('_', ' ').toUpperCase()}</strong> has been refreshed.</p>
              <div style="margin: 30px 0; text-align: center;">
                <a href="${activateUrl}" style="background-color: #f59e0b; color: white; padding: 12px 24px; border-radius: 6px; text-decoration: none; font-weight: bold; display: inline-block;">
                  Activate Administrator Account
                </a>
              </div>
              <p style="color: #6b7280; font-size: 14px;">This renewed link will expire in <strong>48 hours</strong>.</p>
            </div>
          `,
        });
        emailDeliverySuccess = emailResult.success;
      } catch (emailErr) {
        console.error('Failed to send resend email after DB commit:', emailErr);
      }

      return NextResponse.json({
        success: true,
        message: `Invitation successfully resent to ${targetEmail}.`,
        email: targetEmail,
        expiresAt,
        emailDelivered: emailDeliverySuccess,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: CHANGE-ROLE
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'change-role') {
      if (!newRole || !isValidRole(newRole)) {
        return NextResponse.json(
          { error: `Invalid role "${newRole}".`, code: 'INVALID_ROLE' },
          { status: 400 }
        );
      }

      if (!canAssignRole(caller.role, newRole)) {
        return NextResponse.json(
          { error: `Your role (${caller.role}) is not permitted to assign "${newRole}".`, code: 'CANNOT_ASSIGN_ROLE' },
          { status: 403 }
        );
      }

      const now = Date.now();

      await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(adminRef);
        if (!doc.exists) {
          const err: any = new Error(`No administrator record found for ${targetEmail}.`);
          err.code = 'NOT_FOUND';
          err.status = 404;
          throw err;
        }

        const data = doc.data() as AuthorizedAdminRecord;

        const manageCheck = canManageTargetAdmin(
          { role: caller.role, email: callerEmail },
          { role: data.role, email: targetEmail, isImmutable: data.isImmutable }
        );
        if (!manageCheck.allowed) {
          const err: any = new Error(manageCheck.reason || 'Not permitted to modify this administrator.');
          err.code = 'FORBIDDEN';
          err.status = 403;
          throw err;
        }

        if (data.status === 'revoked') {
          const err: any = new Error('Cannot change role of a revoked account.');
          err.code = 'ACCOUNT_REVOKED';
          err.status = 403;
          throw err;
        }

        transaction.update(adminRef, {
          role: newRole,
          statusChangedBy: callerEmail,
          statusChangedAt: now,
          updatedAt: now,
        });

        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'change_role',
          targetEmail,
          previousRole: data.role,
          newRole,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      return NextResponse.json({
        success: true,
        message: `Role for ${targetEmail} updated to ${newRole}.`,
        email: targetEmail,
        newRole,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: SUSPEND
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'suspend') {
      const now = Date.now();
      let linkedUidToRevoke: string | null = null;

      await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(adminRef);
        if (!doc.exists) {
          const err: any = new Error(`No administrator record found for ${targetEmail}.`);
          err.code = 'NOT_FOUND';
          err.status = 404;
          throw err;
        }

        const data = doc.data() as AuthorizedAdminRecord;

        const manageCheck = canManageTargetAdmin(
          { role: caller.role, email: callerEmail },
          { role: data.role, email: targetEmail, isImmutable: data.isImmutable }
        );
        if (!manageCheck.allowed) {
          const err: any = new Error(manageCheck.reason || 'Not permitted to suspend this administrator.');
          err.code = 'FORBIDDEN';
          err.status = 403;
          throw err;
        }

        if (data.status !== 'active') {
          const err: any = new Error(`Cannot suspend account with status "${data.status}". Only active accounts can be suspended.`);
          err.code = 'INVALID_STATUS';
          err.status = 400;
          throw err;
        }

        linkedUidToRevoke = data.linkedUid || null;

        transaction.update(adminRef, {
          status: 'suspended',
          statusChangedBy: callerEmail,
          statusChangedAt: now,
          updatedAt: now,
        });

        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'suspend',
          targetEmail,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      // Immediately invalidate existing Firebase Auth refresh tokens
      if (linkedUidToRevoke) {
        try {
          await getAdminAuth().revokeRefreshTokens(linkedUidToRevoke);
        } catch (revokeErr) {
          console.error('Failed to revoke tokens on account suspension:', revokeErr);
        }
      }

      return NextResponse.json({
        success: true,
        message: `Account for ${targetEmail} has been suspended.`,
        email: targetEmail,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: REACTIVATE
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'reactivate') {
      const now = Date.now();

      await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(adminRef);
        if (!doc.exists) {
          const err: any = new Error(`No administrator record found for ${targetEmail}.`);
          err.code = 'NOT_FOUND';
          err.status = 404;
          throw err;
        }

        const data = doc.data() as AuthorizedAdminRecord;

        const manageCheck = canManageTargetAdmin(
          { role: caller.role, email: callerEmail },
          { role: data.role, email: targetEmail, isImmutable: data.isImmutable }
        );
        if (!manageCheck.allowed) {
          const err: any = new Error(manageCheck.reason || 'Not permitted to reactivate this administrator.');
          err.code = 'FORBIDDEN';
          err.status = 403;
          throw err;
        }

        if (data.status !== 'suspended') {
          const err: any = new Error(`Cannot reactivate account with status "${data.status}". Only suspended accounts can be reactivated.`);
          err.code = 'INVALID_STATUS';
          err.status = 400;
          throw err;
        }

        transaction.update(adminRef, {
          status: 'active',
          statusChangedBy: callerEmail,
          statusChangedAt: now,
          updatedAt: now,
        });

        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'reactivate',
          targetEmail,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      return NextResponse.json({
        success: true,
        message: `Account for ${targetEmail} has been reactivated.`,
        email: targetEmail,
      });
    }

    // ─────────────────────────────────────────────────────────────────────────
    // ACTION: REVOKE
    // ─────────────────────────────────────────────────────────────────────────
    if (action === 'revoke') {
      const now = Date.now();
      let linkedUidToRevoke: string | null = null;

      await db.runTransaction(async (transaction) => {
        const doc = await transaction.get(adminRef);
        if (!doc.exists) {
          const err: any = new Error(`No administrator record found for ${targetEmail}.`);
          err.code = 'NOT_FOUND';
          err.status = 404;
          throw err;
        }

        const data = doc.data() as AuthorizedAdminRecord;

        const manageCheck = canManageTargetAdmin(
          { role: caller.role, email: callerEmail },
          { role: data.role, email: targetEmail, isImmutable: data.isImmutable }
        );
        if (!manageCheck.allowed) {
          const err: any = new Error(manageCheck.reason || 'Not permitted to revoke this administrator.');
          err.code = 'FORBIDDEN';
          err.status = 403;
          throw err;
        }

        if (data.status === 'revoked') {
          const err: any = new Error('This administrator record is already revoked.');
          err.code = 'ALREADY_REVOKED';
          err.status = 400;
          throw err;
        }

        linkedUidToRevoke = data.linkedUid || null;

        // Preserves document with status: 'revoked', revokedAt, and revokedBy
        transaction.update(adminRef, {
          status: 'revoked',
          revokedBy: callerEmail,
          revokedAt: now,
          updatedAt: now,
        });

        const auditDoc = auditLogsRef.doc();
        transaction.set(auditDoc, {
          action: 'revoke',
          targetEmail,
          performedBy: callerEmail,
          performedByUid: callerUid,
          timestamp: now,
        });
      });

      // Immediately invalidate existing Firebase Auth refresh tokens
      if (linkedUidToRevoke) {
        try {
          await getAdminAuth().revokeRefreshTokens(linkedUidToRevoke);
        } catch (revokeErr) {
          console.error('Failed to revoke tokens on account revocation:', revokeErr);
        }
      }

      return NextResponse.json({
        success: true,
        message: `Account for ${targetEmail} has been permanently revoked.`,
        email: targetEmail,
      });
    }

    return NextResponse.json(
      {
        error: `Unsupported action "${action}". Supported actions: invite, resend, change-role, suspend, reactivate, revoke`,
        code: 'UNSUPPORTED_ACTION',
      },
      { status: 400 }
    );
  } catch (error: any) {
    console.error('Error in /api/admin/manage-roles:', error);
    return NextResponse.json(
      {
        error: error.message || 'An error occurred while managing roles.',
        code: error.code || 'INTERNAL_ERROR',
      },
      { status: error.status || 500 }
    );
  }
}
