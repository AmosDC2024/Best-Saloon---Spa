import { initializeApp, getApps, cert, type App } from 'firebase-admin/app';
import { getFirestore, type Firestore } from 'firebase-admin/firestore';
import { getAuth, type Auth, type DecodedIdToken } from 'firebase-admin/auth';
import type { NextRequest } from 'next/server';
import {
  type AdminRole,
  type AdminPermission,
  type AuthorizedAdminRecord,
  isValidRole,
  getRolePermissions,
  SUPERADMIN_EMAIL,
} from './adminRoles';

/**
 * Dedicated Firestore database ID used by Best Creative Hub.
 */
export const CUSTOM_FIRESTORE_DATABASE_ID = 'ai-studio-b32c70e4-f47a-414a-91d3-e027f7dc08e3';

let adminApp: App | null = null;
let adminDb: Firestore | null = null;
let adminAuth: Auth | null = null;

/**
 * Initializes and returns the Firebase Admin App instance.
 * Prevents duplicate initialization across hot reloads or serverless invocations.
 */
export function getAdminApp(): App {
  if (adminApp) {
    return adminApp;
  }

  const existingApps = getApps();
  if (existingApps.length > 0 && existingApps[0]) {
    adminApp = existingApps[0];
    return adminApp;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = process.env.FIREBASE_PRIVATE_KEY?.replace(/\\n/g, '\n');

  if (projectId && clientEmail && privateKey) {
    adminApp = initializeApp({
      credential: cert({
        projectId,
        clientEmail,
        privateKey,
      }),
      projectId,
    });
  } else {
    // Fall back to environment-based project ID or default configuration
    adminApp = initializeApp({
      projectId: projectId || 'gen-lang-client-0990155658',
    });
  }

  return adminApp;
}

/**
 * Returns the Admin Firestore instance connected to the custom database ID.
 */
export function getAdminFirestore(): Firestore {
  if (adminDb) {
    return adminDb;
  }
  const app = getAdminApp();
  adminDb = getFirestore(app, CUSTOM_FIRESTORE_DATABASE_ID);
  return adminDb;
}

/**
 * Returns the Admin Auth instance.
 */
export function getAdminAuth(): Auth {
  if (adminAuth) {
    return adminAuth;
  }
  const app = getAdminApp();
  adminAuth = getAuth(app);
  return adminAuth;
}

export interface AuthenticatedUser {
  uid: string;
  email?: string;
  token: DecodedIdToken;
}

/**
 * Reusable helper to extract and verify a Firebase Auth ID token from a Request, NextRequest,
 * Headers instance, or raw header string.
 *
 * Enforces "Authorization: Bearer <token>" and rejects missing, malformed, or invalid tokens.
 * Returns the authenticated user's verified UID, email, and full decoded token.
 */
export async function verifyAuthToken(
  input: Request | NextRequest | Headers | string,
  checkRevoked: boolean = false
): Promise<AuthenticatedUser> {
  let authHeader: string | null = null;

  if (typeof input === 'string') {
    authHeader = input;
  } else if ('headers' in input && input.headers instanceof Headers) {
    authHeader = input.headers.get('authorization') || input.headers.get('Authorization');
  } else if (input instanceof Headers) {
    authHeader = input.get('authorization') || input.get('Authorization');
  }

  if (!authHeader) {
    throw new Error('Missing Authorization header. Expected "Authorization: Bearer <token>".');
  }

  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  if (!match || !match[1]) {
    throw new Error('Malformed Authorization header. Format must be "Bearer <token>".');
  }

  const idToken = match[1].trim();
  if (!idToken) {
    throw new Error('Empty Firebase Auth ID token provided.');
  }

  const auth = getAdminAuth();
  const decodedToken = await auth.verifyIdToken(idToken, checkRevoked);

  if (!decodedToken || !decodedToken.uid) {
    throw new Error('Invalid token: user identifier (UID) could not be verified.');
  }

  return {
    uid: decodedToken.uid,
    email: decodedToken.email,
    token: decodedToken,
  };
}

export interface VerifiedAdmin {
  authUser: AuthenticatedUser;
  adminRecord: AuthorizedAdminRecord;
  role: AdminRole;
  permissions: readonly AdminPermission[];
}

/**
 * Authoritatively verifies that the caller has admin privileges and optionally
 * possesses the required granular permission.
 *
 * Enforces:
 * 1. Valid Firebase Auth ID token (with checkRevoked = true by default).
 * 2. Authoritative lookup in 'authorized_admins/{email}'.
 * 3. Status must be 'active'. Explicitly rejects 'suspended', 'revoked', and 'invited' states.
 * 4. Linked UID verification: active admin record MUST have a non-empty linkedUid matching authUser.uid.
 * 5. Role is validated against trusted server-side definitions.
 * 6. Granular permission is verified against the server-side role permission matrix.
 *
 * NEVER trusts client-supplied roles, permissions, or users collection role overrides.
 */
export async function verifyAdminPermission(
  input: Request | NextRequest | Headers | string,
  requiredPermission?: AdminPermission,
  checkRevoked: boolean = true
): Promise<VerifiedAdmin> {
  const authUser = await verifyAuthToken(input, checkRevoked);
  const userEmail = authUser.email?.toLowerCase().trim();

  if (!userEmail) {
    const error: any = new Error('Unauthorized: Authenticated account has no associated email address.');
    error.code = 'UNAUTHORIZED';
    error.status = 401;
    throw error;
  }

  const db = getAdminFirestore();
  const adminDoc = await db.collection('authorized_admins').doc(userEmail).get();

  if (!adminDoc.exists) {
    const error: any = new Error('Forbidden: Account is not recognized as an authorized administrator.');
    error.code = 'FORBIDDEN';
    error.status = 403;
    throw error;
  }

  const data = adminDoc.data() as AuthorizedAdminRecord;

  // 1. Status checks
  if (data.status === 'revoked') {
    const error: any = new Error('Forbidden: Administrator account has been revoked.');
    error.code = 'ACCOUNT_REVOKED';
    error.status = 403;
    throw error;
  }

  if (data.status === 'suspended') {
    const error: any = new Error('Forbidden: Administrator account is currently suspended.');
    error.code = 'ACCOUNT_SUSPENDED';
    error.status = 403;
    throw error;
  }

  if (data.status === 'invited') {
    const error: any = new Error('Forbidden: Administrator invitation is pending activation.');
    error.code = 'INVITATION_PENDING';
    error.status = 403;
    throw error;
  }

  if (data.status !== 'active') {
    const error: any = new Error(`Forbidden: Administrator account status is '${data.status}'.`);
    error.code = 'ACCOUNT_INACTIVE';
    error.status = 403;
    throw error;
  }

  // 2. Strict UID binding check: active admin records must have a non-empty linkedUid matching authUser.uid
  if (typeof data.linkedUid !== 'string' || data.linkedUid.trim().length === 0) {
    const error: any = new Error('Forbidden: Administrator record does not have a linked Firebase UID.');
    error.code = 'UID_NOT_LINKED';
    error.status = 403;
    throw error;
  }

  if (data.linkedUid !== authUser.uid) {
    const error: any = new Error('Forbidden: Account identity mismatch. This email is linked to a different Firebase UID.');
    error.code = 'UID_MISMATCH';
    error.status = 403;
    throw error;
  }

  // 3. Server-side role resolution
  const role = data.role;
  if (!isValidRole(role)) {
    const error: any = new Error(`Forbidden: Unknown or invalid administrator role '${role}'.`);
    error.code = 'INVALID_ROLE';
    error.status = 403;
    throw error;
  }

  const permissions = getRolePermissions(role);

  // 4. Granular permission enforcement
  if (requiredPermission && !permissions.includes(requiredPermission)) {
    const error: any = new Error(`Forbidden: Insufficient privileges. Required permission: '${requiredPermission}'.`);
    error.code = 'INSUFFICIENT_PERMISSIONS';
    error.status = 403;
    throw error;
  }

  return {
    authUser,
    adminRecord: data,
    role,
    permissions,
  };
}

/**
 * Verifies that the caller has active admin privileges in the authoritative 'authorized_admins'
 * collection, with token revocation checking enabled.
 *
 * Rejects unauthenticated callers with 401 and non-admin or unauthorized callers with 403.
 */
export async function verifyAdminUser(
  input: Request | NextRequest | Headers | string,
  checkRevoked: boolean = true
): Promise<AuthenticatedUser> {
  const verified = await verifyAdminPermission(input, undefined, checkRevoked);
  return verified.authUser;
}

