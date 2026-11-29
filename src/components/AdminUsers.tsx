'use client';

import React, { useState, useEffect } from 'react';
import { motion, AnimatePresence } from 'motion/react';
import { collection, query, onSnapshot, orderBy } from 'firebase/firestore';
import { db, auth } from '../firebase';
import { handleFirestoreError, OperationType } from '../lib/firebaseUtils';
import { AdminRole, AdminStatus, isValidRole } from '../lib/adminRoles';
import {
  Mail,
  Shield,
  Trash2,
  Plus,
  UserPlus,
  AlertCircle,
  CheckCircle2,
  Loader2,
  User,
  PauseCircle,
  PlayCircle,
  Send,
  Edit2,
  X,
  Check
} from 'lucide-react';
import { toast } from 'sonner';

interface AuthorizedAdmin {
  email: string;
  role?: AdminRole;
  status?: AdminStatus;
  linkedUid?: string | null;
  isImmutable?: boolean;
  invitedBy?: string;
  invitedAt?: number;
  expiresAt?: number;
  activatedAt?: number;
  addedBy?: string;
  createdAt?: any;
}

interface AppUser {
  uid: string;
  displayName: string;
  email: string;
  role: 'client' | 'admin';
  phoneNumber?: string;
}

const AVAILABLE_ROLES: { value: AdminRole; label: string; desc: string }[] = [
  { value: 'receptionist', label: 'Receptionist', desc: 'Front desk check-ins' },
  { value: 'content_manager', label: 'Content Manager', desc: 'Services & gallery' },
  { value: 'booking_manager', label: 'Booking Manager', desc: 'Manage & reschedule bookings' },
  { value: 'full_admin', label: 'Full Admin', desc: 'Bookings, catalog & customers' },
  { value: 'business_admin', label: 'Business Admin', desc: 'Delegated staff & operations' },
  { value: 'superadmin', label: 'Superadmin', desc: 'Complete system authority' },
];

export default function AdminUsers() {
  const [authorizedAdmins, setAuthorizedAdmins] = useState<AuthorizedAdmin[]>([]);
  const [appUsers, setAppUsers] = useState<AppUser[]>([]);
  const [newAdminEmail, setNewAdminEmail] = useState('');
  const [newAdminRole, setNewAdminRole] = useState<AdminRole>('receptionist');
  const [loading, setLoading] = useState(true);
  const [actionLoading, setActionLoading] = useState(false);
  const [message, setMessage] = useState<{ type: 'success' | 'error'; text: string } | null>(null);

  // Editing role state per admin email
  const [editingEmail, setEditingEmail] = useState<string | null>(null);
  const [editingRole, setEditingRole] = useState<AdminRole>('receptionist');

  useEffect(() => {
    // Listen for Authorized Admins
    const qAdmins = query(collection(db, 'authorized_admins'));
    const unsubscribeAdmins = onSnapshot(
      qAdmins,
      (snapshot) => {
        const data = snapshot.docs.map((doc) => doc.data() as AuthorizedAdmin);
        setAuthorizedAdmins(data);
        setLoading(false);
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'authorized_admins');
        setLoading(false);
      }
    );

    // Listen for App Users
    const unsubscribeUsers = onSnapshot(
      collection(db, 'users'),
      (snapshot) => {
        const data = snapshot.docs.map((doc) => doc.data() as AppUser);
        setAppUsers(data);
      },
      (error) => {
        handleFirestoreError(error, OperationType.GET, 'users');
      }
    );

    return () => {
      unsubscribeAdmins();
      unsubscribeUsers();
    };
  }, []);

  const callManageRolesApi = async (body: {
    action: 'invite' | 'resend' | 'change-role' | 'suspend' | 'reactivate' | 'revoke';
    email: string;
    role?: AdminRole;
  }) => {
    const user = auth.currentUser;
    if (!user) {
      throw new Error('You must be signed in as an administrator to perform this action.');
    }
    const token = await user.getIdToken();

    const response = await fetch('/api/admin/manage-roles', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${token}`,
      },
      body: JSON.stringify(body),
    });

    const data = await response.json();
    if (!response.ok) {
      throw new Error(data.error || 'Failed to perform role management operation.');
    }
    return data;
  };

  const handleInviteAdmin = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!newAdminEmail) return;

    setActionLoading(true);
    setMessage(null);

    const email = newAdminEmail.toLowerCase().trim();

    try {
      const result = await callManageRolesApi({
        action: 'invite',
        email,
        role: newAdminRole,
      });

      setNewAdminEmail('');
      const successText = result.emailDelivered
        ? `Invitation sent to ${email} as ${newAdminRole.replace('_', ' ').toUpperCase()}.`
        : `Invitation created for ${email} (Email delivery pending or in mock mode).`;
      setMessage({ type: 'success', text: successText });
      toast.success(successText);
    } catch (error: any) {
      console.error('Error inviting admin:', error);
      const errMsg = error.message || 'Failed to invite administrator. Please check your permissions.';
      setMessage({ type: 'error', text: errMsg });
      toast.error(errMsg);
    } finally {
      setActionLoading(false);
    }
  };

  const handleResendInvite = async (email: string) => {
    setActionLoading(true);
    try {
      const result = await callManageRolesApi({
        action: 'resend',
        email,
      });
      const msg = result.emailDelivered
        ? `Invitation re-sent to ${email}.`
        : `Invitation renewed for ${email}.`;
      toast.success(msg);
    } catch (error: any) {
      toast.error(error.message || 'Failed to resend invitation.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleChangeRole = async (email: string) => {
    if (!isValidRole(editingRole)) return;

    setActionLoading(true);
    try {
      await callManageRolesApi({
        action: 'change-role',
        email,
        role: editingRole,
      });
      toast.success(`Role for ${email} updated to ${editingRole.replace('_', ' ').toUpperCase()}.`);
      setEditingEmail(null);
    } catch (error: any) {
      toast.error(error.message || 'Failed to change role.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleSuspendAdmin = async (email: string) => {
    toast(`Suspend administrative access for ${email}?`, {
      action: {
        label: 'Suspend',
        onClick: async () => {
          setActionLoading(true);
          try {
            await callManageRolesApi({
              action: 'suspend',
              email,
            });
            toast.success(`Administrator ${email} has been suspended.`);
          } catch (error: any) {
            toast.error(error.message || 'Failed to suspend administrator.');
          } finally {
            setActionLoading(false);
          }
        },
      },
    });
  };

  const handleReactivateAdmin = async (email: string) => {
    setActionLoading(true);
    try {
      await callManageRolesApi({
        action: 'reactivate',
        email,
      });
      toast.success(`Administrator ${email} has been reactivated.`);
    } catch (error: any) {
      toast.error(error.message || 'Failed to reactivate administrator.');
    } finally {
      setActionLoading(false);
    }
  };

  const handleRevokeAdmin = async (email: string) => {
    toast(`Are you sure you want to permanently revoke admin access for ${email}?`, {
      action: {
        label: 'Revoke',
        onClick: async () => {
          setActionLoading(true);
          try {
            await callManageRolesApi({
              action: 'revoke',
              email,
            });
            toast.success(`${email} admin authorization has been revoked.`);
          } catch (error: any) {
            toast.error(error.message || 'Failed to revoke administrator.');
          } finally {
            setActionLoading(false);
          }
        },
      },
    });
  };

  const handlePromoteUser = async (user: AppUser) => {
    const defaultRole: AdminRole = 'receptionist';
    if (!window.confirm(`Invite ${user.displayName || user.email} as an administrator (${defaultRole})?`)) return;

    setActionLoading(true);
    try {
      const result = await callManageRolesApi({
        action: 'invite',
        email: user.email.toLowerCase().trim(),
        role: defaultRole,
      });
      const msg = result.emailDelivered
        ? `Invitation sent to ${user.email}.`
        : `Invitation created for ${user.email}.`;
      toast.success(msg);
      setMessage({ type: 'success', text: msg });
    } catch (error: any) {
      toast.error(error.message || 'Failed to promote user.');
    } finally {
      setActionLoading(false);
    }
  };

  if (loading) {
    return (
      <div className="py-12 flex justify-center">
        <Loader2 className="w-8 h-8 text-amber-500 animate-spin" />
      </div>
    );
  }

  const activeOrInvitedAdmins = authorizedAdmins.filter(
    (a) => a.status !== 'revoked'
  );
  const revokedAdmins = authorizedAdmins.filter((a) => a.status === 'revoked');

  return (
    <div className="space-y-12">
      {/* Invite New Admin Form */}
      <div className="bg-zinc-900 p-8 rounded-3xl border border-white/5">
        <div className="flex items-center gap-3 mb-6">
          <div className="w-10 h-10 bg-amber-500/10 rounded-xl flex items-center justify-center text-amber-500">
            <UserPlus className="w-5 h-5" />
          </div>
          <div>
            <h2 className="text-xl font-black uppercase tracking-tight">Authorize Staff / Admin</h2>
            <p className="text-white/40 text-[10px] font-bold uppercase tracking-widest">
              Issue an invitation link with granular server-enforced permissions
            </p>
          </div>
        </div>

        <form onSubmit={handleInviteAdmin} className="space-y-4">
          <div className="flex flex-col md:flex-row gap-4">
            <div className="flex-1 relative">
              <Mail className="absolute left-4 top-1/2 -translate-y-1/2 w-4 h-4 text-white/20" />
              <input
                required
                type="email"
                value={newAdminEmail}
                onChange={(e) => setNewAdminEmail(e.target.value)}
                placeholder="Enter email address"
                className="w-full bg-black/50 border border-white/10 rounded-xl py-4 pl-12 pr-4 text-white placeholder:text-white/20 focus:border-amber-500/50 outline-none transition-all"
              />
            </div>

            <div className="w-full md:w-64">
              <select
                value={newAdminRole}
                onChange={(e) => setNewAdminRole(e.target.value as AdminRole)}
                className="w-full bg-black/50 border border-white/10 rounded-xl py-4 px-4 text-white focus:border-amber-500/50 outline-none transition-all text-sm font-semibold"
              >
                {AVAILABLE_ROLES.map((role) => (
                  <option key={role.value} value={role.value} className="bg-zinc-900 text-white">
                    {role.label}
                  </option>
                ))}
              </select>
            </div>

            <button
              type="submit"
              disabled={actionLoading}
              className="px-8 py-4 bg-amber-500 text-black font-black rounded-xl hover:bg-amber-400 transition-all uppercase tracking-widest flex items-center justify-center gap-2 disabled:opacity-50"
            >
              {actionLoading ? <Loader2 className="w-5 h-5 animate-spin" /> : <Plus className="w-5 h-5" />}
              Send Invite
            </button>
          </div>
          <p className="text-[11px] text-white/40">
            Assigned role: <span className="text-amber-500 font-bold">{AVAILABLE_ROLES.find(r => r.value === newAdminRole)?.label}</span> &bull; {AVAILABLE_ROLES.find(r => r.value === newAdminRole)?.desc}
          </p>
        </form>

        <AnimatePresence>
          {message && (
            <motion.div
              initial={{ opacity: 0, y: -10 }}
              animate={{ opacity: 1, y: 0 }}
              exit={{ opacity: 0, y: -10 }}
              className={`mt-4 p-4 rounded-xl flex items-center gap-3 text-xs font-bold uppercase tracking-widest ${
                message.type === 'success'
                  ? 'bg-emerald-500/10 text-emerald-500 border border-emerald-500/20'
                  : 'bg-red-500/10 text-red-400 border border-red-500/20'
              }`}
            >
              {message.type === 'success' ? <CheckCircle2 className="w-4 h-4" /> : <AlertCircle className="w-4 h-4" />}
              {message.text}
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Authorized Admins List */}
      <div>
        <div className="flex items-center justify-between mb-6 px-2">
          <h3 className="text-sm font-bold uppercase tracking-widest text-white/40">Authorized Administrators</h3>
          <span className="text-xs text-white/30 font-semibold">{activeOrInvitedAdmins.length} active / invited</span>
        </div>

        <div className="grid grid-cols-1 gap-4">
          {activeOrInvitedAdmins.map((admin) => {
            const role = admin.role || 'full_admin';
            const status = admin.status || 'active';
            const isImmutable = admin.isImmutable === true;
            const isEditing = editingEmail === admin.email;

            return (
              <div
                key={admin.email}
                className="bg-zinc-900 p-6 rounded-2xl border border-white/5 flex flex-col md:flex-row md:items-center justify-between gap-4"
              >
                <div className="flex items-center gap-4">
                  <div
                    className={`w-10 h-10 rounded-full flex items-center justify-center ${
                      status === 'active'
                        ? 'bg-amber-500/10 text-amber-500'
                        : status === 'invited'
                        ? 'bg-sky-500/10 text-sky-400'
                        : 'bg-red-500/10 text-red-400'
                    }`}
                  >
                    <Shield className="w-5 h-5" />
                  </div>
                  <div>
                    <div className="flex items-center gap-2 flex-wrap">
                      <h4 className="font-bold text-white">{admin.email}</h4>
                      {isImmutable && (
                        <span className="px-2 py-0.5 bg-amber-500/20 text-amber-400 text-[9px] font-black uppercase tracking-wider rounded">
                          Immutable Superadmin
                        </span>
                      )}
                      <span
                        className={`px-2 py-0.5 text-[9px] font-black uppercase tracking-wider rounded ${
                          status === 'active'
                            ? 'bg-emerald-500/20 text-emerald-400'
                            : status === 'invited'
                            ? 'bg-sky-500/20 text-sky-400'
                            : 'bg-red-500/20 text-red-400'
                        }`}
                      >
                        {status}
                      </span>
                    </div>

                    <div className="flex items-center gap-3 mt-1 text-[11px] text-white/40 flex-wrap">
                      {isEditing ? (
                        <div className="flex items-center gap-2 my-1">
                          <select
                            value={editingRole}
                            onChange={(e) => setEditingRole(e.target.value as AdminRole)}
                            className="bg-black border border-white/20 rounded px-2 py-1 text-white text-xs"
                          >
                            {AVAILABLE_ROLES.map((r) => (
                              <option key={r.value} value={r.value}>
                                {r.label}
                              </option>
                            ))}
                          </select>
                          <button
                            onClick={() => handleChangeRole(admin.email)}
                            disabled={actionLoading}
                            className="p-1 bg-emerald-500 text-black rounded hover:bg-emerald-400"
                            title="Save Role"
                          >
                            <Check className="w-3.5 h-3.5" />
                          </button>
                          <button
                            onClick={() => setEditingEmail(null)}
                            className="p-1 bg-white/10 text-white rounded hover:bg-white/20"
                            title="Cancel"
                          >
                            <X className="w-3.5 h-3.5" />
                          </button>
                        </div>
                      ) : (
                        <span>
                          Role: <strong className="text-white/80">{role.replace('_', ' ').toUpperCase()}</strong>
                        </span>
                      )}
                      {admin.invitedBy && <span>&bull; Invited by: {admin.invitedBy}</span>}
                      {admin.linkedUid ? (
                        <span className="text-emerald-500/60">&bull; Auth UID Linked</span>
                      ) : (
                        <span className="text-amber-500/60">&bull; Pending Activation</span>
                      )}
                    </div>
                  </div>
                </div>

                {/* Administrative Controls */}
                {!isImmutable && (
                  <div className="flex items-center gap-2 self-end md:self-center">
                    {/* Role edit trigger */}
                    {!isEditing && (
                      <button
                        onClick={() => {
                          setEditingEmail(admin.email);
                          setEditingRole(role);
                        }}
                        disabled={actionLoading}
                        className="px-3 py-2 bg-white/5 text-white/60 hover:text-white hover:bg-white/10 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all"
                        title="Change Role"
                      >
                        <Edit2 className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Role</span>
                      </button>
                    )}

                    {/* Resend invite (if invited) */}
                    {status === 'invited' && (
                      <button
                        onClick={() => handleResendInvite(admin.email)}
                        disabled={actionLoading}
                        className="px-3 py-2 bg-sky-500/10 text-sky-400 hover:bg-sky-500/20 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all"
                        title="Resend Invitation"
                      >
                        <Send className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Resend</span>
                      </button>
                    )}

                    {/* Suspend / Reactivate */}
                    {status === 'active' && (
                      <button
                        onClick={() => handleSuspendAdmin(admin.email)}
                        disabled={actionLoading}
                        className="px-3 py-2 bg-amber-500/10 text-amber-400 hover:bg-amber-500/20 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all"
                        title="Suspend Access"
                      >
                        <PauseCircle className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Suspend</span>
                      </button>
                    )}
                    {status === 'suspended' && (
                      <button
                        onClick={() => handleReactivateAdmin(admin.email)}
                        disabled={actionLoading}
                        className="px-3 py-2 bg-emerald-500/10 text-emerald-400 hover:bg-emerald-500/20 rounded-xl text-xs font-semibold flex items-center gap-1.5 transition-all"
                        title="Reactivate Access"
                      >
                        <PlayCircle className="w-3.5 h-3.5" />
                        <span className="hidden sm:inline">Reactivate</span>
                      </button>
                    )}

                    {/* Revoke */}
                    <button
                      onClick={() => handleRevokeAdmin(admin.email)}
                      disabled={actionLoading}
                      className="p-2.5 bg-white/5 text-white/40 rounded-xl hover:bg-red-500 hover:text-white transition-all"
                      title="Permanently Revoke"
                    >
                      <Trash2 className="w-4 h-4" />
                    </button>
                  </div>
                )}
              </div>
            );
          })}
        </div>
      </div>

      {/* Revoked Admins (if any) */}
      {revokedAdmins.length > 0 && (
        <div>
          <h3 className="text-sm font-bold uppercase tracking-widest text-red-500/50 mb-4 px-2">
            Revoked Accounts ({revokedAdmins.length})
          </h3>
          <div className="grid grid-cols-1 gap-2 opacity-60">
            {revokedAdmins.map((admin) => (
              <div
                key={admin.email}
                className="bg-black/30 p-4 rounded-xl border border-white/5 flex items-center justify-between text-xs"
              >
                <div className="flex items-center gap-3">
                  <span className="text-white/40">{admin.email}</span>
                  <span className="px-2 py-0.5 bg-red-500/10 text-red-400 rounded text-[9px] uppercase font-bold">
                    Revoked
                  </span>
                </div>
                <span className="text-white/30 text-[10px]">
                  Role: {admin.role}
                </span>
              </div>
            ))}
          </div>
        </div>
      )}

      {/* App Users List (Potential Admins) */}
      <div>
        <h3 className="text-sm font-bold uppercase tracking-widest text-white/40 mb-6 px-2">Registered Users</h3>
        <div className="grid grid-cols-1 gap-4">
          {appUsers
            .filter((u) => !authorizedAdmins.some((a) => a.email.toLowerCase() === u.email.toLowerCase()))
            .map((user) => (
              <div
                key={user.uid}
                className="bg-zinc-900 p-6 rounded-2xl border border-white/5 flex items-center justify-between gap-4"
              >
                <div className="flex items-center gap-4">
                  <div className="w-10 h-10 bg-white/5 rounded-full flex items-center justify-center text-white/40">
                    <User className="w-5 h-5" />
                  </div>
                  <div>
                    <h4 className="font-bold text-white">{user.displayName || 'Anonymous User'}</h4>
                    <p className="text-xs text-white/40">{user.email}</p>
                  </div>
                </div>
                <button
                  onClick={() => handlePromoteUser(user)}
                  disabled={actionLoading}
                  className="px-4 py-2 bg-white/5 text-white/60 text-[10px] font-bold rounded-lg uppercase tracking-widest hover:bg-amber-500 hover:text-black transition-all disabled:opacity-50"
                >
                  Invite as Admin
                </button>
              </div>
            ))}
        </div>
      </div>
    </div>
  );
}
