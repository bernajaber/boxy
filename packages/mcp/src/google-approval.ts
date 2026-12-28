import {
  type CallToolRequest,
  type CallToolResult,
  type Client,
  CLIENT_CAPABILITIES_META_KEY,
  type ClientCapabilities,
  isInputRequiredResult,
  type RequestOptions,
} from '@modelcontextprotocol/client';
import type {Tool} from '@n8n-werk/core';
import {
  MAX_DETAILS_CHARS,
  MAX_OPTIONS,
  type PendingAction,
  type Question,
} from '@n8n-werk/protocol';

type AskApproval = NonNullable<Parameters<Tool['run']>[1]['askApproval']>;

/** Google asks again when an approval went stale; more rounds than this means something is stuck. */
const MAX_ROUNDS = 5;
const MAX_LABEL_CHARS = 200;
const CUT_NOTE = '\n\n**Shortened: Google sent more than fits here.**';

interface Choice {
  field: string;
  question: Question;
  /** What Google calls each option, by the label the user picks. */
  values: Map<string, string>;
}

/**
 * Calls a tool of Google's servers, showing the user the approval Google asks for before it shares, sends or trashes
 * something. Only the user's pick is sent back: without one, the call isn't repeated and nothing runs.
 */
export async function callWithGoogleApproval(
  client: Client,
  params: CallToolRequest['params'],
  options: RequestOptions,
  label: string,
  capabilities: ClientCapabilities,
  askApproval: AskApproval,
): Promise<CallToolResult> {
  const call = {
    ...params,
    // Said per call, as only calls with a user to ask can answer.
    _meta: {
      ...params._meta,
      [CLIENT_CAPABILITIES_META_KEY]: {
        ...capabilities,
        elicitation: {form: {}},
      },
    },
  };

  let retry = {};

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const result: unknown = await client.callTool(
      {...call, ...retry},
      {...options, allowInputRequired: true},
    );

    if (!isInputRequiredResult(result)) return result as CallToolResult;

    const requests = Object.entries(result.inputRequests ?? {});
    const [key, request] = requests[0] ?? [];
    const choice =
      requests.length === 1 && request?.method === 'elicitation/create'
        ? choiceOf(request.params, label)
        : undefined;

    if (!key || !choice)
      return notRun('Google asked for something Boxy can’t show.');

    const action: PendingAction = {
      kind: 'question',
      questions: [choice.question],
    };

    const answer: {picked?: string} = {};
    const decision = await askApproval({
      decision: 'ask',
      action,
      noRemember: true,
      needsUser: true,
      revise(revised) {
        if (revised.kind !== 'question')
          throw new Error('An answer must be to the same question.');
        if (revised.skipped) return {...action, skipped: true};
        const picked = revised.answers?.[0]?.choices ?? [];
        answer.picked =
          picked.length === 1 ? choice.values.get(picked[0]!) : undefined;

        return answer.picked === undefined
          ? {...action, skipped: true}
          : {...action, answers: [{choices: picked}]};
      },
    });

    if (!decision.approved || answer.picked === undefined) {
      const note = decision.note ? ` (${decision.note})` : '';

      return notRun(`The user didn't approve this call${note}.`);
    }

    retry = {
      requestState: result.requestState,
      inputResponses: {
        [key]: {action: 'accept', content: {[choice.field]: answer.picked}},
      },
    };
  }

  return notRun('Google kept asking for approval.');
}

/** Google's approval form as a question: one field, picked from a list. Undefined for any other form. */
function choiceOf(params: unknown, label: string): Choice | undefined {
  const {message, requestedSchema} = params as {
    message?: string;
    requestedSchema?: {properties?: Record<string, unknown>};
  };

  const fields = Object.entries(requestedSchema?.properties ?? {});
  if (fields.length !== 1) return undefined;
  const [field, raw] = fields[0]!;
  const schema = raw as {title?: string; enum?: string[]; enumNames?: string[]};
  const values = new Map(
    schema.enum?.map((value, i) => [
      (schema.enumNames?.[i]?.trim() || value).slice(0, MAX_LABEL_CHARS),
      value,
    ]),
  );

  // Two options with one label would hide which of them the user picked.
  if (
    values.size < 2 ||
    values.size > MAX_OPTIONS ||
    values.size !== schema.enum?.length
  )
    return undefined;

  const details = `**${label}**\n\n${message ?? ''}`.trim();

  return {
    field,
    values,
    question: {
      type: 'choice',
      prompt: schema.title?.trim().slice(0, 1000) || 'Allow this?',
      details:
        details.length > MAX_DETAILS_CHARS
          ? details.slice(0, MAX_DETAILS_CHARS - CUT_NOTE.length) + CUT_NOTE
          : details,
      options: [...values.keys()].map(option => ({label: option})),
    },
  };
}

const notRun = (reason: string): CallToolResult => ({
  isError: true,
  content: [
    {
      type: 'text',
      text: `${reason} It didn't run. Don't try it another way unless the user asks.`,
    },
  ],
});
