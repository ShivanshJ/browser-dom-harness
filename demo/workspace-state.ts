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
