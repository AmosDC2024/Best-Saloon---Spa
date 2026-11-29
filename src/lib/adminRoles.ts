/**
 * Best Creative Hub — Hierarchical Role-Based Access Control (RBAC)
 * Authoritative Server-Side Role and Permission Definitions
 *
 * All administrative permissions are strictly derived from trusted server-side
 * role definitions. Browser-supplied permissions or claims are NEVER trusted.
 */

export type AdminRole =
  | 'superadmin'
  | 'business_admin'
  | 'full_admin'
  | 'booking_manager'
  | 'receptionist'
  | 'content_manager';

export type AdminPermission =
  | 'manage:roles'
  | 'manage:bookings'
  | 'view:bookings'
  | 'checkin:bookings'
  | 'send:reschedule'
  | 'send:confirmation'
  | 'manage:services'
  | 'manage:gallery'
  | 'view:customers'
  | 'view:audit_logs'
  | 'send:test_link';

export type AdminStatus = 'active' | 'invited' | 'suspended' | 'revoked';

export interface AuthorizedAdminRecord {
  email: string;
  role: AdminRole;
  status: AdminStatus;
  linkedUid?: string | null;
  isImmutable?: boolean;
  invitedBy?: string;
  invitedAt?: number;
  expiresAt?: number;
  activatedAt?: number;
  statusChangedBy?: string;
  statusChangedAt?: number;
  revokedBy?: string;
  revokedAt?: number;
  updatedAt?: number;
  createdAt?: any;
}

/**
 * Server-side matrix of authoritative permissions granted to each role.
 */
export const ROLE_PERMISSIONS: Record<AdminRole, readonly AdminPermission[]> = {
  superadmin: [
    'manage:roles',
    'manage:bookings',
    'view:bookings',
    'checkin:bookings',
    'send:reschedule',
    'send:confirmation',
    'manage:services',
    'manage:gallery',
    'view:customers',
    'view:audit_logs',
    'send:test_link',
  ],
  business_admin: [
    'manage:roles',
    'manage:bookings',
    'view:bookings',
    'checkin:bookings',
    'send:reschedule',
    'send:confirmation',
    'manage:services',
    'manage:gallery',
    'view:customers',
    'view:audit_logs',
    'send:test_link',
  ],
  full_admin: [
    'manage:bookings',
    'view:bookings',
    'checkin:bookings',
    'send:reschedule',
    'send:confirmation',
    'manage:services',
    'manage:gallery',
    'view:customers',
    'view:audit_logs',
  ],
  booking_manager: [
    'manage:bookings',
    'view:bookings',
    'checkin:bookings',
    'send:reschedule',
    'send:confirmation',
    'view:customers',
  ],
  receptionist: [
    'view:bookings',
    'checkin:bookings',
    'send:confirmation',
    'view:customers',
  ],
  content_manager: [
    'manage:services',
    'manage:gallery',
  ],
} as const;

/**
 * The permanent, immutable superadmin email.
 */
export const SUPERADMIN_EMAIL = 'osiamijnr@gmail.com';

/**
 * Delegated staff roles that business administrators can assign and manage.
 * Business administrators CANNOT grant superadmin or business_admin roles.
 */
export const DELEGATED_STAFF_ROLES: readonly AdminRole[] = [
  'full_admin',
  'booking_manager',
  'receptionist',
  'content_manager',
] as const;

export const ALL_ROLES: readonly AdminRole[] = [
  'superadmin',
  'business_admin',
  ...DELEGATED_STAFF_ROLES,
] as const;

/**
 * Type guard for AdminRole.
 */
export function isValidRole(role: unknown): role is AdminRole {
  return typeof role === 'string' && (ALL_ROLES as readonly string[]).includes(role);
}

/**
 * Returns permissions granted to the specified role.
 */
export function getRolePermissions(role: AdminRole): readonly AdminPermission[] {
  return ROLE_PERMISSIONS[role] || [];
}

/**
 * Checks if a given role possesses a required permission.
 */
export function hasPermission(role: AdminRole, permission: AdminPermission): boolean {
  return getRolePermissions(role).includes(permission);
}

/**
 * Validates whether a caller may assign a specific target role.
 */
export function canAssignRole(callerRole: AdminRole, targetRole: AdminRole): boolean {
  if (callerRole === 'superadmin') {
    // Superadmin can assign business_admin and delegated staff roles
    return targetRole !== 'superadmin';
  }
  if (callerRole === 'business_admin') {
    // Business admin can only assign delegated staff roles
    return (DELEGATED_STAFF_ROLES as readonly AdminRole[]).includes(targetRole);
  }
  return false;
}

/**
 * Determines whether a caller can manage (change role, suspend, reactivate, revoke)
 * a target administrator record.
 */
export function canManageTargetAdmin(
  caller: { role: AdminRole; email: string },
  target: { role: AdminRole; email: string; isImmutable?: boolean }
): { allowed: boolean; reason?: string } {
  const callerEmail = caller.email.toLowerCase();
  const targetEmail = target.email.toLowerCase();

  // Superadmin account is globally immutable
  if (targetEmail === SUPERADMIN_EMAIL || target.isImmutable) {
    return {
      allowed: false,
      reason: 'Superadmin account is immutable and cannot be modified, suspended, or revoked.',
    };
  }

  // Prevent self-destructive operations (suspension, revocation, demoting self)
  if (callerEmail === targetEmail) {
    return {
      allowed: false,
      reason: 'Administrators cannot modify, suspend, or revoke their own account.',
    };
  }

  // Superadmin can manage anyone else
  if (callerRoleIsSuperadmin(caller.role)) {
    return { allowed: true };
  }

  // Business Admin hierarchy restrictions
  if (caller.role === 'business_admin') {
    if (target.role === 'superadmin') {
      return {
        allowed: false,
        reason: 'Business administrators cannot manage the Superadmin account.',
      };
    }
    if (target.role === 'business_admin') {
      return {
        allowed: false,
        reason: 'Business administrators cannot manage other business administrators.',
      };
    }
    if ((DELEGATED_STAFF_ROLES as readonly AdminRole[]).includes(target.role)) {
      return { allowed: true };
    }
    return {
      allowed: false,
      reason: 'Business administrators can only manage delegated staff accounts.',
    };
  }

  return {
    allowed: false,
    reason: 'Caller does not have administrator management privileges.',
  };
}

function callerRoleIsSuperadmin(role: AdminRole): boolean {
  return role === 'superadmin';
}
