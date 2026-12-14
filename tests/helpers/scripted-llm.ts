import type { ChatMessage, LlmClient, LlmResponse, ToolCall } from '../../src/index.js';

interface RecordedToolExecution {
  call: ToolCall;
  payload: Record<string, unknown> | null;
}

const OMITTED_SNAPSHOT = '[previous DOM snapshot omitted — use latest snapshot]';

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isSyntheticTurnContext(content: string): boolean {
  return content.startsWith('[Browser state: viewing ') || content.startsWith('Current Plan:');
}

function extractActiveUserTurn(messages: readonly ChatMessage[]): {
  prompt: string;
  runMessages: ChatMessage[];
} {
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'user' && !isSyntheticTurnContext(msg.content)) {
      return {
        prompt: msg.content.trim(),
        runMessages: messages.slice(i + 1),
      };
    }
  }
  return { prompt: '', runMessages: [] };
}

function collectToolExecutions(
  runMessages: readonly ChatMessage[],
): RecordedToolExecution[] {
  const callsById = new Map<string, ToolCall>();
  const executions: RecordedToolExecution[] = [];

  for (const msg of runMessages) {
    if (msg.role === 'assistant' && msg.toolCalls) {
      for (const call of msg.toolCalls) {
        callsById.set(call.id, call);
      }
    } else if (msg.role === 'tool') {
      const call = msg.toolCallId ? callsById.get(msg.toolCallId) : undefined;
      if (!call) {
        continue;
      }
      let payload: Record<string, unknown> | null = null;
      try {
        const parsed: unknown = JSON.parse(msg.content);
        if (isPlainObject(parsed)) {
          payload = parsed;
        }
      } catch {
        payload = null;
      }
      executions.push({ call, payload });
    }
  }

  return executions;
}

function extractLatestSnapshotContent(
  executions: readonly RecordedToolExecution[],
): string | null {
  for (let i = executions.length - 1; i >= 0; i--) {
    const snapshot = executions[i].payload?.snapshot;
    if (
      isPlainObject(snapshot) &&
      typeof snapshot.content === 'string' &&
      snapshot.content !== OMITTED_SNAPSHOT
    ) {
      return snapshot.content;
    }
  }
  return null;
}

/** Compact snapshots drop ids, so the scripted model matches role + accessible name instead. */
const COMPACT_PATTERNS_BY_ID: Record<string, RegExp> = {
  'dark-mode-switch': /\] switch "Dark Mode/,
  'user-profile-button': /\] button "Profile/,
  'account-save-button': /\] button "Save Changes/,
  'account-email-input': /\] textbox "[^"]*(?:email|@)/i,
};

function findElementIndexById(
  snapshotContent: string | null,
  id: string,
): number | null {
  if (!snapshotContent) {
    return null;
  }
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const idPattern = new RegExp(`\\bid=(?:"${escaped}"|'${escaped}'|${escaped})(?:[\\s/>]|$)`, 'i');

  const compactPattern = COMPACT_PATTERNS_BY_ID[id];

  for (const line of snapshotContent.split('\n')) {
    const idxMatch = /^\s*\*?\[(\d+)\]/.exec(line);
    if (!idxMatch) {
      continue;
    }
    if (idPattern.test(line) || compactPattern?.test(line)) {
      return Number.parseInt(idxMatch[1], 10);
    }
  }
  return null;
}

function makeCallResponse(
  id: string,
  name: string,
  args: Record<string, unknown>,
): LlmResponse {
  return {
    content: '',
    toolCalls: [{ id, name, arguments: args }],
  };
}

function makeReply(content: string): LlmResponse {
  return { content, toolCalls: [] };
}

function handleDarkModePrompt(
  executions: readonly RecordedToolExecution[],
  nextId: () => string,
): LlmResponse {
  const snapshot = extractLatestSnapshotContent(executions);
  const hasInspected = executions.some((e) => e.call.name === 'get_current_page');

  if (!hasInspected) {
    return makeCallResponse(nextId(), 'get_current_page', {});
  }

  const darkIdx = findElementIndexById(snapshot, 'dark-mode-switch');
  const clickedDark = executions.some(
    (e) =>
      e.call.name === 'dom_action' &&
      e.call.arguments.op === 'click' &&
      e.payload?.ok === true &&
      darkIdx !== null &&
      e.call.arguments.index === darkIdx,
  );

  // Also detect if dark mode click was already recorded by checking an earlier execution's arguments
  const darkSwitchEverClicked = executions.some((e, idx) => {
    if (e.call.name !== 'dom_action' || e.call.arguments.op !== 'click' || e.payload?.ok !== true) {
      return false;
    }
    const prevSnapshot = extractLatestSnapshotContent(executions.slice(0, idx));
    const idxAtTime = findElementIndexById(prevSnapshot, 'dark-mode-switch');
    return idxAtTime !== null && e.call.arguments.index === idxAtTime;
  });

  if (clickedDark || darkSwitchEverClicked) {
    return makeReply('Switched Acme Workspace to dark mode via the Profile menu toggle.');
  }

  if (darkIdx !== null) {
    return makeCallResponse(nextId(), 'dom_action', { op: 'click', index: darkIdx });
  }

  const profileIdx = findElementIndexById(snapshot, 'user-profile-button');
  if (profileIdx !== null) {
    return makeCallResponse(nextId(), 'dom_action', { op: 'click', index: profileIdx });
  }

  return makeReply(
    'Could not locate the Profile menu button (#user-profile-button) in the current DOM snapshot.',
  );
}

function handleAccountFormPrompt(
  executions: readonly RecordedToolExecution[],
  nextId: () => string,
): LlmResponse {
  const snapshot = extractLatestSnapshotContent(executions);
  const planUpdates = executions.filter((e) => e.call.name === 'update_plan');

  if (planUpdates.length === 0) {
    return makeCallResponse(nextId(), 'update_plan', {
      steps: [
        { id: 'open-account', title: 'Navigate to Account Settings', status: 'in_progress' },
        { id: 'attempt-save', title: 'Submit the account form', status: 'pending' },
        {
          id: 'fix-email',
          title: 'Fill required email and retry Save if disabled',
          status: 'pending',
        },
      ],
    });
  }

  const saveIdx = findElementIndexById(snapshot, 'account-save-button');
  const emailIdx = findElementIndexById(snapshot, 'account-email-input');
  const hasNavigatedAccount = executions.some(
    (e) => e.call.name === 'navigate' && e.call.arguments.path === '/account',
  );

  if (!hasNavigatedAccount && saveIdx === null) {
    return makeCallResponse(nextId(), 'navigate', { path: '/account' });
  }

  const disabledFailure = executions.some(
    (e) =>
      e.call.name === 'dom_action' &&
      e.call.arguments.op === 'click' &&
      e.payload?.ok === false &&
      e.payload?.errorCode === 'ELEMENT_DISABLED',
  );

  const filledEmail = executions.some(
    (e) =>
      e.call.name === 'dom_action' &&
      e.call.arguments.op === 'input' &&
      e.payload?.ok === true,
  );

  const succeededSave = executions.some(
    (e) =>
      e.call.name === 'dom_action' &&
      e.call.arguments.op === 'click' &&
      e.payload?.ok === true,
  );

  if (!disabledFailure && !succeededSave) {
    if (saveIdx === null) {
      return makeReply('Could not find the Account Save button (#account-save-button) on the page.');
    }
    return makeCallResponse(nextId(), 'dom_action', { op: 'click', index: saveIdx });
  }

  if (disabledFailure && planUpdates.length < 2) {
    return makeCallResponse(nextId(), 'update_plan', {
      steps: [
        { id: 'open-account', title: 'Navigate to Account Settings', status: 'completed' },
        {
          id: 'attempt-save',
          title: 'Submit the account form',
          status: 'blocked',
          note: 'Save button disabled until a valid email is entered',
        },
        {
          id: 'fix-email',
          title: 'Fill required email and retry Save if disabled',
          status: 'in_progress',
        },
      ],
    });
  }

  if (!filledEmail) {
    if (emailIdx === null) {
      return makeReply('Could not find the required email field (#account-email-input).');
    }
    return makeCallResponse(nextId(), 'dom_action', {
      op: 'input',
      index: emailIdx,
      value: 'alex@acme.dev',
    });
  }

  if (!succeededSave) {
    if (saveIdx === null) {
      return makeReply('Could not find the Account Save button (#account-save-button) to retry.');
    }
    return makeCallResponse(nextId(), 'dom_action', { op: 'click', index: saveIdx });
  }

  if (planUpdates.length < 3) {
    return makeCallResponse(nextId(), 'update_plan', {
      steps: [
        { id: 'open-account', title: 'Navigate to Account Settings', status: 'completed' },
        {
          id: 'attempt-save',
          title: 'Submit the account form',
          status: 'completed',
          note: 'Submitted after filling required email',
        },
        {
          id: 'fix-email',
          title: 'Fill required email and retry Save if disabled',
          status: 'completed',
        },
      ],
    });
  }

  return makeReply(
    'Navigated to /account, detected ELEMENT_DISABLED on Save Changes, filled alex@acme.dev, and submitted the account form.',
  );
}

function handleWhereDarkModePrompt(
  executions: readonly RecordedToolExecution[],
  nextId: () => string,
): LlmResponse {
  const snapshot = extractLatestSnapshotContent(executions);
  const hasInspected = executions.some((e) => e.call.name === 'get_current_page');
  const hasHighlighted = executions.some(
    (e) => e.call.name === 'highlight' && e.payload?.ok === true,
  );

  if (hasHighlighted) {
    return makeReply('I opened the Profile menu and highlighted the Dark Mode toggle for you.');
  }

  if (!hasInspected) {
    return makeCallResponse(nextId(), 'get_current_page', {});
  }

  const darkIdx = findElementIndexById(snapshot, 'dark-mode-switch');
  if (darkIdx !== null) {
    return makeCallResponse(nextId(), 'highlight', {
      index: darkIdx,
      message: 'Click here to toggle Dark Mode.',
    });
  }

  const profileIdx = findElementIndexById(snapshot, 'user-profile-button');
  if (profileIdx !== null) {
    return makeCallResponse(nextId(), 'dom_action', { op: 'click', index: profileIdx });
  }

  return makeReply('Could not locate the Profile menu button to reveal the Dark Mode toggle.');
}

function handleBillingSummaryPrompt(
  executions: readonly RecordedToolExecution[],
  nextId: () => string,
): LlmResponse {
  const apiCall = executions.find(
    (e) => e.call.name === 'call_api' && e.call.arguments.action === 'get_billing_summary',
  );
  if (!apiCall) {
    return makeCallResponse(nextId(), 'call_api', {
      action: 'get_billing_summary',
      args: {},
    });
  }
  const summary = apiCall.payload?.result;
  if (isPlainObject(summary)) {
    return makeReply(
      `Current plan: ${String(summary.planName)} ($${String(summary.monthlyTotalUsd)}/mo, ` +
        `${String(summary.activeSeats)}/${String(summary.includedSeats)} seats used, next invoice ${String(summary.nextInvoiceDate)}).`,
    );
  }
  return makeReply('Fetched the billing summary.');
}

/**
 * Creates a deterministic LlmClient for showcasing browser-dom-harness without an OpenAI API key.
 */
export function createScriptedDemoLlm(): LlmClient {
  let callSeq = 0;
  const nextId = () => {
    callSeq += 1;
    return `scripted-call-${callSeq}`;
  };

  return {
    async complete({ messages }): Promise<LlmResponse> {
      const { prompt, runMessages } = extractActiveUserTurn(messages);
      const normalized = prompt.toLowerCase();
      const executions = collectToolExecutions(runMessages);

      if (
        normalized.includes('where') &&
        normalized.includes('dark mode')
      ) {
        return handleWhereDarkModePrompt(executions, nextId);
      }

      if (normalized.includes('dark mode')) {
        return handleDarkModePrompt(executions, nextId);
      }

      if (normalized.includes('account form') || (normalized.includes('submit') && normalized.includes('account'))) {
        return handleAccountFormPrompt(executions, nextId);
      }

      if (normalized.includes('billing')) {
        return handleBillingSummaryPrompt(executions, nextId);
      }

      return makeReply(
        'Scripted Demo supports: "switch to dark mode", "submit the account form", "where is the dark mode toggle?", and "check billing summary". Switch to Live OpenAI mode for arbitrary prompts.',
      );
    },
  };
}
