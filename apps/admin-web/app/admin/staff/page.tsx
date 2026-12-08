'use client';

import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { ShieldCheck, UserPlus, UserMinus } from 'lucide-react';
import {
  api,
  Button,
  Card,
  Dialog,
  ErrorState,
  PageHeader,
  SearchInput,
  Skeleton,
  useToast,
  errorMessage,
  type AdminStaffMember,
  type InvitationEmailStatus,
  useAuthUser,
} from '@eticketsgo/web-kit';
import { AccountContact, accountContactText } from '../../../components/account-contact';
import { dutyLabel, dutyWhat } from '@/lib/duty-words';

/**
 * Who works in the back office, and what each of them may do.
 *
 * ── WHAT THIS SCREEN IS FOR ────────────────────────────────────────────────────────
 * Until recently there was one admin role and every admin route accepted it, so anybody
 * who could reach this console could do everything on it. Duties are now named
 * capabilities, and this is where they are handed out.
 *
 * The screen leans on two things being visible rather than implied: that a super admin
 * holds everything by role (so their list is not editable and saying so beats showing an
 * empty box), and that granting `ADMIN_MANAGE` effectively grants everything, because an
 * account that can change permissions can change its own.
 */
const RISKY = new Set([
  'ADMIN_MANAGE',
  'REFUND_APPROVE',
  'PLATFORM_CONFIG',
  'PAYOUT_MANAGE',
  // Verifies a bank account / records money as sent. Never both for the same account.
  'BANK_VERIFY',
  'PAYOUT_EXECUTE',
  // Replays jobs and syncs, and lets a compensation execute or a money finding close.
  'OPS_EXECUTE',
  'FINANCE_APPROVE',
  'FINANCE_RESOLVE',
]);

/**
 * What a brand-new back-office account starts with: nothing.
 *
 * Emphatically not a default bundle. The old behaviour was that every admin could do
 * everything, and a screen that pre-ticks a generous preset quietly restores it for anybody
 * who clicks through without reading. Whoever adds the person picks the duties on purpose.
 */
const ADD_DEFAULT: string[] = [];

export default function StaffPage() {
  // The API refuses a change to your own duties (it needs a second person), so your own card
  // says so instead of offering a button that can only fail.
  const { user: me } = useAuthUser();
  const qc = useQueryClient();
  const toast = useToast();
  const [editing, setEditing] = useState<AdminStaffMember | null>(null);
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [search, setSearch] = useState('');
  /** Whose access is about to be removed. Revoking takes the role and every duty at once. */
  const [revoking, setRevoking] = useState<AdminStaffMember | null>(null);
  const [resettingMfa, setResettingMfa] = useState<AdminStaffMember | null>(null);

  const staffQ = useQuery({ queryKey: ['admin', 'staff'], queryFn: () => api.admin.staff.list() });
  const catalogueQ = useQuery({
    queryKey: ['admin', 'staff', 'catalogue'],
    queryFn: () => api.admin.staff.catalogue(),
  });

  /*
    Finding somebody to promote.

    A search over EXISTING accounts, because an admin is a real person and you should see
    who you are granting access to before you grant it.

    This used to be the ONLY option, on the reasoning that minting credentials here would
    mean handing out passwords the account holder never picked and an administrator has
    seen. That reasoning was right, and invitations are what make it obsolete: the invitee
    claims the account through a single-use link and chooses their own password, which
    nobody here ever learns. So somebody who has not signed up can now be invited — see the
    branch below, where the dead end used to be.
  */
  const candidatesQ = useQuery({
    queryKey: ['admin', 'users', search],
    queryFn: () => api.users.adminList({ page: 1, pageSize: 10, q: search }),
    enabled: adding && search.trim().length >= 2,
  });

  /*
    Whether the invitation email for somebody just invited left. Never the link: it goes to the
    invitee's address only, so no administrator holds a credential for an account they did not
    open (owner decision, 2026-10-26).
  */
  const [inviteSent, setInviteSent] = useState<{
    email: string;
    status: InvitationEmailStatus;
  } | null>(null);

  const inviteNew = useMutation({
    mutationFn: () => api.admin.staff.invite(search.trim(), [...selected]),
    onSuccess: (r) => {
      toast.push(
        r.invitationEmail === 'SENT'
          ? `Invitation sent to ${r.email}.`
          : 'Invitation saved, but the email could not be sent.',
        r.invitationEmail === 'SENT' ? 'success' : 'error',
      );
      setInviteSent({ email: r.email, status: r.invitationEmail });
      qc.invalidateQueries({ queryKey: ['admin', 'staff'] });
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  // A whole address, not a fragment — "srinivasm.vec" is a half-typed search, not somebody
  // to invite, and offering to invite it would create an account nobody can receive mail at.
  const looksLikeEmail = /^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(search.trim());

  const promote = useMutation({
    mutationFn: (userId: string) => api.admin.staff.grantAdminRole(userId, [...selected]),
    onSuccess: () => {
      toast.push('Back-office access granted.', 'success');
      qc.invalidateQueries({ queryKey: ['admin', 'staff'] });
      setAdding(false);
      setSearch('');
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const revoke = useMutation({
    mutationFn: (userId: string) => api.admin.staff.revoke(userId),
    onSuccess: () => {
      toast.push('Back-office access removed.', 'success');
      qc.invalidateQueries({ queryKey: ['admin', 'staff'] });
      setRevoking(null);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const resetMfa = useMutation({
    mutationFn: (userId: string) => api.admin.staff.resetMfa(userId),
    onSuccess: () => {
      toast.push('Authenticator removed. They set up a new one at their next sign-in.', 'success');
      setResettingMfa(null);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  useEffect(() => {
    if (adding) setSelected(new Set(ADD_DEFAULT));
  }, [adding]);

  useEffect(() => {
    if (editing) {
      setSelected(new Set(editing.permissions));
      setNote('');
    }
  }, [editing]);

  const save = useMutation({
    mutationFn: () => api.admin.staff.setPermissions(editing!.id, [...selected], note || undefined),
    onSuccess: () => {
      toast.push(
        `Permissions updated for ${accountContactText(editing?.email) ?? editing?.fullName}.`,
        'success',
      );
      qc.invalidateQueries({ queryKey: ['admin', 'staff'] });
      setEditing(null);
    },
    onError: (e) => toast.push(errorMessage(e), 'error'),
  });

  const toggle = (permission: string) =>
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(permission)) next.delete(permission);
      else next.add(permission);
      return next;
    });

  return (
    <div className="space-y-6">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <PageHeader
          title="Back-office staff"
          description="Who can reach this console, and exactly what each of them may do."
        />
        <Button onClick={() => setAdding(true)}>
          <UserPlus className="mr-1.5 h-4 w-4" /> Add staff
        </Button>
      </div>

      {staffQ.isError ? (
        <ErrorState
          message="We couldn't load staff. Please try again."
          onRetry={() => staffQ.refetch()}
        />
      ) : staffQ.isLoading || !staffQ.data ? (
        <Skeleton className="h-64 w-full" />
      ) : (
        <div className="space-y-3">
          {staffQ.data.map((person) => (
            <Card key={person.id}>
              <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="min-w-0">
                  <p className="font-medium text-text-primary">
                    {person.fullName}
                    {person.isSuperAdmin ? (
                      <span className="ml-2 inline-flex items-center gap-1 rounded-full bg-tint-primary px-2 py-0.5 text-brand-meta font-medium text-action-primary">
                        <ShieldCheck className="h-3 w-3" /> Super admin
                      </span>
                    ) : null}
                  </p>
                  <AccountContact
                    email={person.email}
                    className="text-brand-meta text-text-muted"
                  />
                </div>
                {person.isSuperAdmin ? (
                  /*
                    Not editable, and the reason is written out rather than left as a
                    disabled control. A super admin holds everything BY ROLE — showing them
                    an empty permission list would read as "can do nothing", which is the
                    exact opposite of the truth.
                  */
                  <span className="text-brand-meta text-text-muted">
                    Holds every permission. Change this at the database level, deliberately.
                  </span>
                ) : person.id === me?.id ? (
                  <span className="text-brand-meta text-text-muted">
                    These are your own duties. Another member of staff who manages staff can change
                    them.
                  </span>
                ) : (
                  <div className="flex gap-2">
                    <Button size="sm" variant="outline" onClick={() => setEditing(person)}>
                      Change duties
                    </Button>
                    <Button
                      size="sm"
                      variant="ghost"
                      onClick={() => setRevoking(person)}
                      className="text-status-error"
                    >
                      <UserMinus className="mr-1.5 h-4 w-4" /> Remove access
                    </Button>
                  </div>
                )}
              </div>

              <div className="mt-2">
                <Button size="sm" variant="ghost" onClick={() => setResettingMfa(person)}>
                  <ShieldCheck className="mr-1.5 h-4 w-4" /> Reset authenticator
                </Button>
              </div>

              <div className="mt-3 flex flex-wrap gap-1.5">
                {person.permissions.length === 0 ? (
                  <span className="text-brand-meta text-text-muted">
                    No duties assigned — can sign in and see nothing.
                  </span>
                ) : (
                  person.permissions.map((p) => (
                    <span
                      key={p}
                      title={dutyWhat(p) ?? undefined}
                      className={`rounded-full px-2 py-0.5 text-brand-meta ${
                        RISKY.has(p)
                          ? 'bg-status-warning/10 text-text-primary'
                          : 'bg-background-subtle text-text-secondary'
                      }`}
                    >
                      {dutyLabel(p)}
                    </span>
                  ))
                )}
              </div>
            </Card>
          ))}
        </div>
      )}

      {/*
        Confirmed, with the person named. One click used to take away somebody's back-office
        role and every duty they held, and putting it back means choosing each duty again.
      */}
      <Dialog
        open={revoking !== null}
        onClose={() => setRevoking(null)}
        title={revoking ? `Remove access for ${revoking.fullName}?` : 'Remove access?'}
      >
        {revoking ? (
          <div className="space-y-4">
            <p className="text-brand-control text-text-secondary">
              <strong className="text-text-primary">{revoking.fullName}</strong> (
              {accountContactText(revoking.email)}) loses the back-office role and every duty they
              hold, and can no longer use this console. Giving access back means choosing their
              duties again.
            </p>
            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setRevoking(null)}>
                Cancel
              </Button>
              <Button
                variant="danger"
                loading={revoke.isPending}
                onClick={() => revoke.mutate(revoking.id)}
              >
                Remove access
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={editing !== null}
        onClose={() => setEditing(null)}
        title={editing ? `Duties for ${editing.fullName}` : 'Duties'}
        size="lg"
      >
        {editing ? (
          <div className="space-y-4">
            <DutyChecklist
              catalogue={catalogueQ.data}
              selected={selected}
              toggle={toggle}
              setSelected={setSelected}
            />

            <input
              aria-label="Why"
              placeholder="Why (optional) — a ticket, an approval, a rota"
              value={note}
              onChange={(e) => setNote(e.target.value)}
              className="w-full rounded-md border border-border bg-background-surface px-3 py-2 text-brand-control text-text-primary placeholder:text-text-muted focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring/50"
            />

            <div className="flex justify-end gap-2">
              <Button variant="outline" onClick={() => setEditing(null)}>
                Cancel
              </Button>
              <Button loading={save.isPending} onClick={() => save.mutate()}>
                Save duties
              </Button>
            </div>
          </div>
        ) : null}
      </Dialog>

      <Dialog
        open={resettingMfa !== null}
        onClose={() => setResettingMfa(null)}
        title="Reset authenticator"
        description="For someone who lost their phone and their recovery codes."
      >
        <div className="space-y-4">
          <p className="text-brand-control text-text-primary">
            This removes the authenticator for{' '}
            <strong>
              {accountContactText(resettingMfa?.email) ?? resettingMfa?.fullName ?? 'this person'}
            </strong>{' '}
            and signs them out everywhere. They must set up a new one at their next sign-in. You
            cannot do this for your own account. It is written to the audit history.
          </p>
          <div className="flex justify-end gap-2">
            <Button variant="outline" onClick={() => setResettingMfa(null)}>
              Cancel
            </Button>
            <Button
              loading={resetMfa.isPending}
              onClick={() => resettingMfa && resetMfa.mutate(resettingMfa.id)}
            >
              Reset authenticator
            </Button>
          </div>
        </div>
      </Dialog>

      <Dialog
        open={adding}
        onClose={() => {
          setAdding(false);
          // Not still sitting there next time somebody opens this dialog for a different person.
          setInviteSent(null);
        }}
        title="Add back-office staff"
        size="lg"
      >
        <div className="space-y-4">
          {inviteSent && (
            <div className="space-y-2 rounded-md border border-border bg-background-canvas p-3">
              <p className="text-brand-control text-text-primary">
                {inviteSent.status === 'SENT' ? (
                  <>
                    Invitation sent to <strong>{inviteSent.email}</strong>
                  </>
                ) : (
                  <>
                    We could not email <strong>{inviteSent.email}</strong>
                  </>
                )}
              </p>
              <p className="text-brand-meta text-text-muted">
                {inviteSent.status === 'SENT'
                  ? 'They open the link in that email, confirm the address with a code and choose a password. It works once and expires in seven days. Their duties are already recorded; the account cannot be used until then.'
                  : 'Email is not working right now, so nobody has the invitation link. The account cannot be used. Try again once email works.'}
              </p>
            </div>
          )}
          <div>
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="Find someone by name or email…"
            />
            <p className="mt-1.5 text-brand-meta text-text-muted">
              {/*
                Said out loud, because "add staff" usually means "create an account" and it
                does not here. The person has to already have signed up — we never set
                somebody else's password.
              */}
              They need an ETicketsGo account already. Pick the duties below, then choose who gets
              them.
            </p>
          </div>

          <DutyChecklist
            catalogue={catalogueQ.data}
            selected={selected}
            toggle={toggle}
            setSelected={setSelected}
          />

          <div className="space-y-1">
            {search.trim().length < 2 ? (
              <p className="text-brand-meta text-text-muted">
                Type at least two characters to search.
              </p>
            ) : candidatesQ.isLoading ? (
              <Skeleton className="h-20 w-full" />
            ) : (candidatesQ.data?.data ?? []).length === 0 ? (
              /*
                Where the dead end used to be. "They may not have signed up yet" was true
                and completely unhelpful — it named the obstacle and offered nothing.
              */
              <div className="space-y-2 rounded-md border border-border p-3">
                <p className="text-brand-meta text-text-muted">Nobody matches “{search}”.</p>
                {looksLikeEmail ? (
                  <>
                    <p className="text-brand-control text-text-primary">
                      Invite <strong>{search.trim()}</strong> instead. They&rsquo;ll get a link to
                      set their own password — you never see it.
                    </p>
                    <Button
                      size="sm"
                      loading={inviteNew.isPending}
                      disabled={selected.size === 0}
                      onClick={() => inviteNew.mutate()}
                    >
                      Send invitation
                    </Button>
                    {selected.size === 0 && (
                      // The duties are the point of the screen; inviting with none would
                      // create a back-office account that can do nothing.
                      <p className="text-brand-meta text-text-muted">
                        Choose at least one duty above first.
                      </p>
                    )}
                  </>
                ) : (
                  <p className="text-brand-meta text-text-muted">
                    Search by name, or type a full email address to invite somebody new.
                  </p>
                )}
              </div>
            ) : (
              candidatesQ.data!.data.map((u) => {
                const already = u.roles.includes('ADMIN') || u.roles.includes('SUPER_ADMIN');
                return (
                  <div
                    key={u.id}
                    className="flex items-center justify-between gap-3 rounded-md border border-border px-3 py-2"
                  >
                    <div className="min-w-0">
                      <p className="truncate text-brand-control text-text-primary">{u.fullName}</p>
                      {/* Candidates include customers, and some sign in by phone only. */}
                      <AccountContact
                        email={u.email}
                        phone={u.phone}
                        className="text-brand-meta text-text-muted"
                      />
                    </div>
                    {already ? (
                      // Shown rather than hidden: a person searching for somebody who is
                      // already staff needs to know that, not to wonder why they vanished.
                      <span className="shrink-0 text-brand-meta text-text-muted">
                        Already staff
                      </span>
                    ) : (
                      <Button
                        size="sm"
                        loading={promote.isPending && promote.variables === u.id}
                        onClick={() => promote.mutate(u.id)}
                      >
                        Grant access
                      </Button>
                    )}
                  </div>
                );
              })
            )}
          </div>
        </div>
      </Dialog>
    </div>
  );
}

/**
 * The duty checklist, shared by "add staff" and "change duties".
 *
 * One component rather than two copies, because a warning that appears on one screen and
 * not the other is worse than no warning: it teaches that the absence of one means safe.
 */
function DutyChecklist({
  catalogue,
  selected,
  toggle,
  setSelected,
}: {
  catalogue?: {
    permissions: string[];
    presets: { key: string; label: string; description: string; grants: string[] }[];
  };
  selected: Set<string>;
  toggle: (permission: string) => void;
  setSelected: (next: Set<string>) => void;
}) {
  // About forty duties. Finding one ("Approve fee changes") by scrolling a short box was the
  // complaint; a filter, a running summary of what is ticked and the active preset fix that.
  const [filter, setFilter] = useState('');
  const permissions = catalogue?.permissions ?? [];
  const q = filter.trim().toLowerCase();
  const shown = q
    ? permissions.filter((p) =>
        `${dutyLabel(p)} ${dutyWhat(p) ?? ''} ${p}`.toLowerCase().includes(q),
      )
    : permissions;
  const sameSet = (grants: string[]) =>
    grants.length === selected.size && grants.every((g) => selected.has(g));
  const picked = permissions.filter((p) => selected.has(p));

  return (
    <>
      {/*
          Presets first, because the common case is "make this person a refund desk"
          and nobody should have to know which twelve boxes that means. They only fill
          the checkboxes in — what gets saved is always the explicit set below, so
          editing a preset later never silently changes what somebody already holds.
        */}
      {(catalogue?.presets ?? []).length > 0 && (
        <div>
          <p className="mb-2 text-brand-meta font-medium text-text-secondary">Start from</p>
          <div className="flex flex-wrap gap-2">
            {catalogue!.presets.map((preset) => {
              const active = sameSet(preset.grants);
              return (
                <button
                  key={preset.key}
                  type="button"
                  title={preset.description}
                  aria-pressed={active}
                  onClick={() => setSelected(new Set(preset.grants))}
                  className={`rounded-md border px-2.5 py-1 text-brand-meta transition-colors ${
                    active
                      ? 'border-action-primary bg-action-primary text-action-primary-foreground'
                      : 'border-border text-text-primary hover:bg-background-subtle'
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>
        </div>
      )}

      <div className="space-y-2 rounded-md border border-border p-3" data-testid="duty-summary">
        <div className="flex items-center justify-between gap-3">
          <p className="text-brand-meta font-medium text-text-secondary">
            {picked.length === 0
              ? 'No duties chosen yet'
              : `${picked.length} ${picked.length === 1 ? 'duty' : 'duties'} chosen`}
          </p>
          {picked.length > 0 && (
            <button
              type="button"
              onClick={() => setSelected(new Set())}
              className="text-brand-meta text-action-primary hover:underline"
            >
              Clear all
            </button>
          )}
        </div>
        {picked.length > 0 && (
          <div className="flex flex-wrap gap-1.5">
            {picked.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => toggle(p)}
                aria-label={`Remove ${dutyLabel(p)}`}
                className="inline-flex items-center gap-1 rounded-full border border-border bg-background-subtle px-2 py-0.5 text-brand-meta text-text-primary hover:border-status-error"
              >
                {dutyLabel(p)}
                <span aria-hidden="true">×</span>
              </button>
            ))}
          </div>
        )}
      </div>

      <div>
        <label className="sr-only" htmlFor="duty-filter">
          Find a duty
        </label>
        <input
          id="duty-filter"
          type="search"
          value={filter}
          onChange={(e) => setFilter(e.target.value)}
          placeholder="Find a duty, e.g. fee, bank, refund"
          className="mb-2 w-full rounded-md border border-border bg-background-canvas px-3 py-2 text-brand-control text-text-primary placeholder:text-text-muted"
        />
        <div className="max-h-[45vh] space-y-1.5 overflow-auto pr-1">
          {shown.length === 0 && (
            <p className="p-1.5 text-brand-meta text-text-muted">No duty matches “{filter}”.</p>
          )}
          {shown.map((permission) => (
            <label
              key={permission}
              className="flex cursor-pointer items-start gap-2.5 rounded-md p-1.5 hover:bg-background-subtle"
            >
              <input
                type="checkbox"
                checked={selected.has(permission)}
                onChange={() => toggle(permission)}
                className="mt-0.5 h-4 w-4 shrink-0 cursor-pointer accent-action-primary"
              />
              <span className="min-w-0">
                <span className="text-brand-control text-text-primary">
                  {dutyLabel(permission)}
                </span>
                {/* Every duty says what it hands over; the two that are dangerous say it in amber. */}
                {dutyWhat(permission) && (
                  <span
                    className={`block text-brand-meta ${
                      permission === 'ADMIN_MANAGE' || permission === 'REFUND_APPROVE'
                        ? 'text-status-warning'
                        : 'text-text-muted'
                    }`}
                  >
                    {dutyWhat(permission)}
                  </span>
                )}
              </span>
            </label>
          ))}
        </div>
      </div>
    </>
  );
}
