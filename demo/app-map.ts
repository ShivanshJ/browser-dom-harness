import type { ApiActionHandler, AppMap } from '../src/index.js';

export interface DemoInvite {
  email: string;
  role: 'member' | 'admin';
  sentAt: string;
}

export interface DemoWorkspaceState {
  planName: string;
  monthlyTotalUsd: number;
  activeSeats: number;
  includedSeats: number;
  nextInvoiceDate: string;
  invites: DemoInvite[];
}

export function createInitialDemoState(): DemoWorkspaceState {
  return {
    planName: 'Pro Team',
    monthlyTotalUsd: 149,
    activeSeats: 6,
    includedSeats: 10,
    nextInvoiceDate: '2027-01-01',
    invites: [
      { email: 'maya@acme.dev', role: 'admin', sentAt: '2026-12-01' },
      { email: 'liam@acme.dev', role: 'member', sentAt: '2026-12-05' },
    ],
  };
}

export const DEMO_APP_MAP: AppMap = {
  appName: 'Acme Workspace',
  pages: [
    {
      path: '/dashboard',
      title: 'Dashboard',
      description:
        'Workspace overview with live metrics, recent team activity, navigation tabs, and Profile menu.',
      surfaces: [
        {
          name: 'Header Bar',
          description:
            'Persistent top navigation bar with Dashboard, Account, Billing tabs and the Profile menu button.',
          elements: [
            '#nav-dashboard',
            '#nav-account',
            '#nav-billing',
            '#user-profile-button',
          ],
        },
        {
          name: 'Profile Menu',
          description:
            'Dropdown revealed after clicking #user-profile-button. Contains the Dark Mode switch and quick route links.',
          elements: [
            '#dark-mode-switch',
            '#menu-account-link',
            '#menu-billing-link',
          ],
        },
      ],
      actions: ['get_billing_summary', 'create_invite'],
    },
    {
      path: '/account',
      title: 'Account Settings',
      description:
        'User profile and contact email form. Save Changes stays disabled until a valid email address is provided.',
      surfaces: [
        {
          name: 'Account Form',
          description:
            'Form with name (#account-name-input), required email (#account-email-input), role (#account-role-select), and Save Changes (#account-save-button).',
          elements: [
            '#account-name-input',
            '#account-email-input',
            '#account-role-select',
            '#account-save-button',
          ],
        },
      ],
      actions: [],
    },
    {
      path: '/billing',
      title: 'Billing & Team',
      description:
        'Subscription plan summary, seat utilization, and team member invitation controls.',
      surfaces: [
        {
          name: 'Subscription Summary',
          description: 'Displays current plan, seat count, and monthly spend.',
          elements: ['#refresh-billing-button'],
        },
        {
          name: 'Invite Teammate',
          description: 'Invite a new member by email and role.',
          elements: [
            '#invite-email-input',
            '#invite-role-select',
            '#send-invite-button',
          ],
        },
      ],
      actions: ['get_billing_summary', 'create_invite'],
    },
  ],
  actions: [
    {
      name: 'get_billing_summary',
      description:
        'Return current subscription plan, seat usage, monthly spend, and recent invitations.',
      paramsSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
    },
    {
      name: 'create_invite',
      description: 'Send a workspace invitation email to a new team member.',
      paramsSchema: {
        type: 'object',
        properties: {
          email: {
            type: 'string',
            description: 'Invitee email address (e.g. "jordan@acme.dev").',
          },
          role: {
            type: 'string',
            enum: ['member', 'admin'],
            description: 'Workspace role (defaults to "member").',
          },
        },
        required: ['email'],
        additionalProperties: false,
      },
    },
  ],
};

export function createDemoApiHandlers(
  state: DemoWorkspaceState = createInitialDemoState(),
  onStateChange?: () => void,
): Record<string, ApiActionHandler> {
  return {
    get_billing_summary: () => ({
      planName: state.planName,
      monthlyTotalUsd: state.monthlyTotalUsd,
      activeSeats: state.activeSeats,
      includedSeats: state.includedSeats,
      nextInvoiceDate: state.nextInvoiceDate,
      recentInvites: state.invites.slice(0, 5),
    }),
    create_invite: (args) => {
      const email = typeof args.email === 'string' ? args.email.trim() : '';
      if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        throw new Error('create_invite requires a valid "email" string.');
      }
      const role = args.role === 'admin' ? 'admin' : 'member';
      const invite: DemoInvite = {
        email,
        role,
        sentAt: new Date().toISOString().slice(0, 10),
      };
      state.invites.unshift(invite);
      state.activeSeats += 1;
      onStateChange?.();
      return {
        invited: invite.email,
        role: invite.role,
        status: 'sent',
        activeSeats: state.activeSeats,
      };
    },
  };
}
