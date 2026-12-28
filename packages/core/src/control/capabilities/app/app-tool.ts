import type {AppDomain, AppProposal} from '@n8n-werk/protocol';
import type {z} from 'zod';

import {decideApp} from '../../policy/approval-policy.ts';
import {
  type RunContext,
  type Tool,
  type ToolResult,
  toolFromDef,
} from '../tools/define-tool.ts';

export type ProposalOf<D extends AppDomain> = Extract<AppProposal, {domain: D}>;

/**
 * A tool that manages one domain of Boxy's own setup. Reads run right away; a change becomes a proposal the
 * client shows as a card, and runs once the user approves it, as they may have adjusted it.
 */
export interface AppToolDef<D extends AppDomain, S extends z.ZodType> {
  domain: D;
  description: string;
  schema: S;
  /** The change a call would make, or null for calls that only read. Throws when the call can't be made. */
  propose(
    input: z.infer<S>,
  ): ProposalOf<D> | null | Promise<ProposalOf<D> | null>;
  /** The proposal to apply after the user changed `proposed` on the card; throws if the change isn't allowed. */
  revise?(proposed: ProposalOf<D>, revised: ProposalOf<D>): ProposalOf<D>;
  /** Whether the change runs without a card; asks when absent. */
  autoApprove?(proposal: ProposalOf<D>): boolean;
  /** Ignore standing allow rules for changes governed by a narrower permission. */
  noRemember?(proposal: ProposalOf<D>): boolean;
  /** Whether the card needs something only the user can give, so it shows even with Full access. */
  needsUser?(proposal: ProposalOf<D>): boolean;
  /** Answers a read (`approved` null), or applies the proposal the user approved. */
  run(
    input: z.infer<S>,
    approved: Approved<D> | null,
    ctx: RunContext,
  ): Promise<ToolResult>;
}

/** A proposal as the user approved it; `edited` when they changed it first. */
export interface Approved<D extends AppDomain> {
  proposal: ProposalOf<D>;
  edited: boolean;
}

export function appTool<D extends AppDomain, S extends z.ZodType>(
  def: AppToolDef<D, S>,
): Tool {
  const proposals = new WeakMap<object, Promise<ProposalOf<D> | null>>();

  const propose = (input: z.infer<S>) => {
    const key = input as object;
    if (!proposals.has(key))
      proposals.set(
        key,
        Promise.resolve().then(() => def.propose(input)),
      );

    return proposals.get(key)!;
  };

  return toolFromDef({
    description: def.description,
    schema: def.schema,
    async approval(input, {shown}) {
      if (shown?.kind === 'app')
        proposals.set(
          input as object,
          Promise.resolve(shown.proposal as ProposalOf<D>),
        );
      const proposal = await propose(input);
      if (!proposal) return null;

      return {
        decision: def.autoApprove?.(proposal) ? 'allow' : decideApp(),
        action: {kind: 'app', proposal},
        ...(def.noRemember?.(proposal) && {noRemember: true}),
        ...(def.needsUser?.(proposal) && {needsUser: true}),
        revise(revised) {
          if (
            revised.kind !== 'app' ||
            revised.proposal.domain !== def.domain
          ) {
            throw new Error(
              "A proposal can't change into a different kind of change.",
            );
          }

          if (!def.revise) throw new Error("This proposal can't be changed.");

          return {
            kind: 'app',
            proposal: def.revise(proposal, revised.proposal as ProposalOf<D>),
          };
        },
      };
    },
    async run(input, ctx) {
      const proposed = await propose(input);
      if (!proposed) return def.run(input, null, ctx);
      if (ctx.approved?.kind !== 'app')
        throw new Error("This change needs the user's approval.");
      const proposal = ctx.approved.proposal as ProposalOf<D>;

      return def.run(
        input,
        {
          proposal,
          edited: JSON.stringify(proposal) !== JSON.stringify(proposed),
        },
        ctx,
      );
    },
  });
}
