import type { ApiActionHandler } from '../../src/index.js';
import {
  createInitialDemoState,
  type DemoInvite,
  type DemoWorkspaceState,
} from '../../demo/workspace-state.js';

/** Test-only API handlers over the demo workspace state. The playground registers none. */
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
