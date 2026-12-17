'use client';

import { usePathname } from 'next/navigation';
import { useEffect, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import Link from 'next/link';
import { Rocket } from 'lucide-react';
import {
  AppShell,
  RequireAuth,
  SectionTabs,
  api,
  brandButtonClasses,
  setOrganizationSuspendedHandler,
  useLogout,
  type ShellNotice,
} from '@eticketsgo/web-kit';
import { SuspendedOrganizationScreen } from '@/components/suspended-organization';
import { consoleState, suspendedOrganizations } from '@/lib/suspension';
import { storefrontOrigin } from '@/lib/storefront-url';
import { navFor } from '@/components/organizer-nav';
import { OrgProvider, OrgSwitcher } from '@/components/org-context';
import { useOnboardingDismissed, useOnboardingProgress } from '@/lib/onboarding';
import { WorkspaceTheme, useWorkspace } from '@/components/workspace-chrome';
import { DeskNotificationsButton, DeskSchemeSwitch } from '@/components/desk-chrome';
import { OrganizerLegalFooter } from '@/components/organizer-legal-footer';
import { OrganizerAccountDetails } from '@/components/account-menu-details';

const renderAccountDetails = (close: () => void) => <OrganizerAccountDetails onDone={close} />;

/**
 * A page that exists to become paper gets no shell.
 *
 * The sidebar, the org switcher and the app frame are useful on a screen and are wasted ink
 * on a sheet — and hiding them with print CSS is worse than not rendering them: the usual
 * trick pulls the printable area out of the document flow, which prints exactly one page and
 * silently drops every ticket after the first. Authentication still applies; only the
 * furniture goes.
 */
function isPrintRoute(path: string): boolean {
  return path.endsWith('/print') || path.includes('/print/');
}

/**
 * The bell in the top bar, with the organizer stream's real unread count.
 *
 * The same count the notification centre reads, scoped to the ORGANIZER audience so a person
 * who also buys tickets does not see their customer messages counted here. Until it answers -
 * or if it fails - the bell shows no number rather than a guessed one.
 */
function OrganizerNotifications() {
  const { data } = useQuery({
    queryKey: ['notifications', 'unread-count', 'ORGANIZER'],
    queryFn: () => api.notifications.unreadCount('ORGANIZER'),
    staleTime: 30_000,
    refetchInterval: 60_000,
  });
  return <DeskNotificationsButton href="/organizer/notifications" unread={data?.unreadCount} />;
}

/**
 * "Finish setup, 3 of 5 done" at the top of the sidebar, while setup is unfinished.
 *
 * Get started used to be a permanent sidebar row under Overview; a setup checklist is a job
 * done once, so it is offered only while there is something left, and it goes when the required
 * steps are done (or the organizer chose "Skip for now" on the page). The same server action
 * list as Get started and Overview, read from the same react-query key.
 */
function useSetupNotice(orgId: string, enabled: boolean): ShellNotice | null {
  const dismissed = useOnboardingDismissed();
  const { completed, total, allComplete, isLoading, isError } = useOnboardingProgress(
    orgId,
    enabled,
  );
  /*
    Until the organization is approved, the sidebar counts the APPROVAL checklist, the same
    numbers Get started shows at the top. Counting the "build your first event" steps instead
    showed "0 of 3 done" beside a 100% complete application.
  */
  const application = useQuery({
    queryKey: ['organizer', 'application', orgId],
    queryFn: () => api.organizations.application(orgId),
    enabled: enabled && Boolean(orgId),
    staleTime: 30_000,
  });
  const app = application.data;
  if (enabled && !dismissed && app && app.stage !== 'APPROVED') {
    if (app.stage === 'REJECTED' || app.stage === 'SUSPENDED') return null;
    const { done, total: needed } = app.progress;
    return {
      label: app.stageLabel,
      detail: `${done} of ${needed} done`,
      href: '/organizer/onboarding',
      icon: Rocket,
      progress: needed ? done / needed : 0,
    };
  }
  if (!enabled || dismissed || isLoading || isError || total === 0 || allComplete) return null;
  // Not known yet whether the organizer is approved: show nothing rather than the wrong count.
  if (application.isLoading) return null;
  return {
    label: 'Finish setup',
    detail: `${completed} of ${total} done`,
    href: '/organizer/onboarding',
    icon: Rocket,
    progress: completed / total,
  };
}

/**
 * The organizer's own masthead, their palette, and their team's chrome.
 *
 * Split out from the layout because it reads the workspace, and the layout's job is to decide
 * whether there should be chrome at all (a print route gets none).
 */
function OrganizerChrome({ children }: { children: React.ReactNode }) {
  const workspace = useWorkspace();
  /*
    Read from the shell, which sits OUTSIDE OrgProvider, so the organization list is reached
    through the same small store the masthead uses. A nav that waited for a provider below it
    would blank on every navigation.
  */
  const nav = navFor({ doesFilmBusiness: workspace.doesFilmBusiness, can: workspace.can });
  const canCreate = workspace.can.financials || workspace.can.ownerActions;
  const pathname = usePathname() ?? '';
  // Owners and managers set an organization up; check-in staff have nothing to finish.
  const setup = useSetupNotice(workspace.id ?? '', workspace.can.financials);
  return (
    <AppShell
      brand="Organizer"
      nav={nav}
      workspace={{ name: workspace.name, logoUrl: workspace.logoUrl }}
      headerAccessory={<DeskSchemeSwitch />}
      accountRole={workspace.roleLabel}
      /*
        The account menu names the active organization and, for somebody in more than one,
        switches it. Organizer settings are the organization's, not the account's, so the menu
        has no settings link.
      */
      accountDetails={renderAccountDetails}
      sidebarNotice={setup}
      notifications={<OrganizerNotifications />}
      /*
        The console's one primary action, for the members who can create events. Check-in
        staff cannot, and are not offered it - the same rule their sidebar follows.
      */
      primaryAction={canCreate ? { label: 'Create event', href: '/organizer/events/new' } : null}
      /*
        On a phone the top bar has no room for it beside the appearance switch, so the primary
        action leads the menu instead: there, with its words, rather than nowhere.
      */
      drawerAccessory={
        canCreate ? (
          <Link
            href="/organizer/events/new"
            className={`w-full ${brandButtonClasses('primary', 'md')}`}
          >
            Create event
          </Link>
        ) : undefined
      }
      // Organizer pages are tables, schedules and seat maps; the frame should not be what
      // squeezes them. Forms and prose keep their own measure inside it - see AppShell.
      width="fluid"
      /*
        The brand layer's desk (docs/design/DESIGN-SYSTEM.md): paper and ink, no navy. Admin keeps
        the classic frame until it adopts the system; the shell's behaviour is the same in both.
      */
      appearance="desk"
    >
      <WorkspaceTheme />
      <OrgProvider>
        <div className="mb-4 flex justify-end empty:mb-0">
          <OrgSwitcher />
        </div>
        {/* Finance's Payouts / Receipts / Refunds as tabs. */}
        <SectionTabs items={nav} pathname={pathname} />
        {children}
        <OrganizerLegalFooter country={workspace.registeredCountry} />
      </OrgProvider>
    </AppShell>
  );
}

/**
 * The organizer console, or - when every organization this person belongs to is SUSPENDED - the
 * suspended screen and nothing else (owner decision, 2026-10-26).
 *
 * The API is the enforcement: every organizer route answers 403 ORGANIZATION_SUSPENDED for a
 * suspended organization, whatever made the session. This decides what to DRAW. It reads the
 * same organization list the console already loads (the API lists a suspended organization by
 * name and status only), and when any request comes back ORGANIZATION_SUSPENDED - the suspension
 * landed while the console was open - it re-reads the list, which then closes the console.
 */
function SuspensionGate({ children }: { children: React.ReactNode }) {
  const qc = useQueryClient();
  const logout = useLogout();
  const { data } = useQuery({
    queryKey: ['organizations', 'mine'],
    queryFn: () => api.organizations.listMine(),
  });
  const [store, setStore] = useState<string | null>(null);
  useEffect(() => setStore(storefrontOrigin(window.location)), []);
  useEffect(() => {
    setOrganizationSuspendedHandler(() => {
      void qc.invalidateQueries({ queryKey: ['organizations', 'mine'] });
    });
    return () => setOrganizationSuspendedHandler(null);
  }, [qc]);

  if (consoleState(data) === 'suspended') {
    return (
      <SuspendedOrganizationScreen
        organizations={suspendedOrganizations(data).map((o) => ({ id: o.id, name: o.name }))}
        storefront={store}
        onSignOut={() => void logout()}
      />
    );
  }
  return <>{children}</>;
}

/*
  The console is RequireAuth's `frame`, not a child of it: drawn round the wait while the
  session is confirmed, and the same element when the page replaces the spinner. A refresh
  therefore shows the console from the first paint instead of an empty page with a spinner and
  then the whole console appearing round it, and nothing in it is remounted at that moment.
*/
const organizerFrame = (content: React.ReactNode) => (
  <SuspensionGate>
    <OrganizerChrome>{content}</OrganizerChrome>
  </SuspensionGate>
);

export default function OrganizerLayout({ children }: { children: React.ReactNode }) {
  const pathname = usePathname();

  if (isPrintRoute(pathname)) {
    return (
      <RequireAuth
        roles={['ORGANIZER_OWNER', 'ORGANIZER_MANAGER', 'CHECKIN_STAFF', 'ADMIN', 'SUPER_ADMIN']}
        roleMismatchRedirect="/start"
      >
        <SuspensionGate>
          <OrgProvider>{children}</OrgProvider>
        </SuspensionGate>
      </RequireAuth>
    );
  }

  return (
    <RequireAuth
      roles={['ORGANIZER_OWNER', 'ORGANIZER_MANAGER', 'CHECKIN_STAFF', 'ADMIN', 'SUPER_ADMIN']}
      // A signed-in account without an organizer role is not an intruder, it is somebody who
      // has not created their organization yet — the step that grants the role. Sending them
      // there beats telling them their account cannot access the area that would fix it.
      roleMismatchRedirect="/start"
      frame={organizerFrame}
    >
      {children}
    </RequireAuth>
  );
}
