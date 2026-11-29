import {
  assertDevelopmentOnly,
  CliFlagSummary,
  FlagsmithAdminClient,
  GuardianConfig,
  loadConfig,
} from '@release-guardian/shared';
import { ExperimentLabService } from '@release-guardian/experiment-lab';
import { analyzeReleaseState } from './analyzer.js';
import { ReleaseProposal } from './types.js';

export interface PostEvalSummary {
  name: string;
  enabled: boolean;
  value: unknown;
  variant?: string | null;
  reason?: string | null;
}

export const SMOKE_VERIFICATION_IDENTITY = 'stable_smoke_user_01';

/**
 * Verifies both CLI flag state and `flagsmith eval` output match the intended Development mutation.
 */
export function verifyPostExecutionStates(
  proposal: ReleaseProposal,
  postFlagState: CliFlagSummary,
  postEvalState: PostEvalSummary,
): void {
  if (!postFlagState || postFlagState.feature !== proposal.featureName) {
    throw new Error(
      `POST_EXECUTION_VERIFICATION_FAILED: Expected CLI flag "${proposal.featureName}", got "${String(postFlagState?.feature)}".`,
    );
  }
  if (!postEvalState || postEvalState.name !== proposal.featureName) {
    throw new Error(
      `POST_EXECUTION_VERIFICATION_FAILED: Expected eval feature "${proposal.featureName}", got "${String(postEvalState?.name)}".`,
    );
  }

  if (proposal.action === 'ROLLOUT_WINNER') {
    const target = proposal.targetVariant ?? 'express_one_click';
    const hasWinningFlagState =
      postFlagState.enabled === true &&
      (String(postFlagState.value) === target ||
        (postFlagState.variants ?? []).some(
          (v) => (v.key === target || String(v.value) === target) && Number(v.weight) === 100,
        ));
    if (!hasWinningFlagState) {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: CLI flag "${proposal.featureName}" is not rolled out to 100% "${target}".`,
      );
    }
    const evalMatches =
      postEvalState.enabled === true &&
      (postEvalState.variant === target || String(postEvalState.value) === target);
    if (!evalMatches) {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: flagsmith eval for "${SMOKE_VERIFICATION_IDENTITY}" returned "${String(postEvalState.variant ?? postEvalState.value)}" instead of "${target}".`,
      );
    }
  } else if (proposal.action === 'ROLLBACK_TO_CONTROL') {
    const hasControlFlagState =
      postFlagState.enabled === true &&
      (postFlagState.variants ?? []).every((v) => Number(v.weight) === 0);
    if (!hasControlFlagState || String(postFlagState.value) !== 'control') {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: CLI flag "${proposal.featureName}" did not revert to "control".`,
      );
    }
    const evalControl =
      postEvalState.enabled === true &&
      (postEvalState.variant === 'control' || String(postEvalState.value) === 'control');
    if (!evalControl) {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: flagsmith eval for "${SMOKE_VERIFICATION_IDENTITY}" did not resolve to "control".`,
      );
    }
  } else if (proposal.action === 'DISABLE_FLAG') {
    if (postFlagState.enabled !== false || postEvalState.enabled !== false) {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: Flag "${proposal.featureName}" is still enabled after DISABLE_FLAG.`,
      );
    }
  }
}

export interface ValidatedCompletionPayload {
  mode: 'experiment_complete' | 'cli_fallback' | 'noop';
  devEnvironmentKey: string;
  experimentId?: number;
  body?: {
    rollout_decision: 'variant' | 'control';
    rollout_variant?: number;
  };
}

/**
 * Validates all required environment IDs/keys and Flagsmith experiment completion fields
 * BEFORE any API or CLI mutation executes.
 */
export function validateExecutionPayload(
  proposal: ReleaseProposal,
  cfg: GuardianConfig,
): ValidatedCompletionPayload {
  assertDevelopmentOnly(proposal.environment, cfg);

  const devKey = cfg.devEnvironmentKey?.trim();
  const projectId = cfg.projectId?.trim();
  if (!devKey) {
    throw new Error('INVALID_ROLLOUT_PAYLOAD: Development environment key (FLAGSMITH_DEV_ENVIRONMENT_KEY) is empty or missing.');
  }
  if (!projectId) {
    throw new Error('INVALID_ROLLOUT_PAYLOAD: Project ID (FLAGSMITH_PROJECT_ID) is empty or missing.');
  }
  if (!proposal.featureName || !proposal.featureName.trim()) {
    throw new Error('INVALID_ROLLOUT_PAYLOAD: featureName is empty or missing.');
  }
  if (proposal.plannedRequest?.environmentId !== undefined && proposal.plannedRequest?.environmentId !== null) {
    if (!Number.isInteger(proposal.plannedRequest.environmentId) || proposal.plannedRequest.environmentId <= 0) {
      throw new Error('INVALID_ROLLOUT_PAYLOAD: environmentId must be a positive integer.');
    }
  }

  if (proposal.action === 'HOLD_AND_COLLECT_DATA' || proposal.action === 'EXPERIMENT_COMPLETED') {
    return { mode: 'noop', devEnvironmentKey: devKey };
  }

  const isRunningExp = proposal.evidence.experimentStatus === 'running';
  if (isRunningExp) {
    const expId = proposal.evidence.experimentId;
    if (typeof expId !== 'number' || !Number.isInteger(expId) || expId <= 0) {
      throw new Error('INVALID_ROLLOUT_PAYLOAD: experimentId must be a positive integer for running experiment completion.');
    }
    if (proposal.action === 'ROLLOUT_WINNER') {
      const variantId = proposal.plannedRequest?.body?.rollout_variant ?? proposal.targetVariantOptionId;
      if (typeof variantId !== 'number' || !Number.isInteger(variantId) || variantId <= 0) {
        throw new Error('INVALID_ROLLOUT_PAYLOAD: rollout_variant must be a positive integer for ROLLOUT_WINNER.');
      }
      return {
        mode: 'experiment_complete',
        devEnvironmentKey: devKey,
        experimentId: expId,
        body: {
          rollout_decision: 'variant',
          rollout_variant: variantId,
        },
      };
    }
    if (proposal.action === 'ROLLBACK_TO_CONTROL') {
      return {
        mode: 'experiment_complete',
        devEnvironmentKey: devKey,
        experimentId: expId,
        body: {
          rollout_decision: 'control',
        },
      };
    }
  }

  if (proposal.action === 'ROLLOUT_WINNER') {
    const variantId = proposal.targetVariantOptionId;
    if (typeof variantId !== 'number' || !Number.isInteger(variantId) || variantId <= 0) {
      throw new Error('INVALID_ROLLOUT_PAYLOAD: targetVariantOptionId must be a positive integer for ROLLOUT_WINNER.');
    }
  }

  return { mode: 'cli_fallback', devEnvironmentKey: devKey };
}

/**
 * Enforces mandatory human-in-the-loop approval before executing any Flagsmith
 * CLI or Management API mutation in Development. Never mutates Production.
 */
export class FlagPilotService {
  private readonly cfg: GuardianConfig;
  private readonly admin: FlagsmithAdminClient;
  private readonly proposals = new Map<string, ReleaseProposal>();

  constructor(cfg: GuardianConfig = loadConfig()) {
    this.cfg = cfg;
    this.admin = new FlagsmithAdminClient(cfg);
  }

  /**
   * Registers a proposal directly (primarily for unit/validation tests without mutating Flagsmith).
   */
  registerProposalForTest(proposal: ReleaseProposal): void {
    this.proposals.set(proposal.id, proposal);
  }

  async createProposal(lab: ExperimentLabService): Promise<ReleaseProposal> {
    const state = await lab.getState(false);
    const proposal = await analyzeReleaseState(state, this.cfg);
    this.proposals.set(proposal.id, proposal);
    return proposal;
  }

  listProposals(): ReleaseProposal[] {
    return [...this.proposals.values()].sort((a, b) => b.createdAt.localeCompare(a.createdAt));
  }

  getProposal(id: string): ReleaseProposal {
    const found = this.proposals.get(id);
    if (!found) {
      throw new Error(`Proposal "${id}" not found`);
    }
    return found;
  }

  rejectProposal(id: string, reason = 'Rejected by human reviewer'): ReleaseProposal {
    const proposal = this.getProposal(id);
    if (proposal.status !== 'PENDING_APPROVAL') {
      throw new Error(`Proposal "${id}" is already ${proposal.status}`);
    }
    proposal.status = 'REJECTED';
    proposal.decidedAt = new Date().toISOString();
    proposal.decisionNote = reason;
    return proposal;
  }

  /**
   * Executes an approved proposal ONLY after explicit human confirmation and full payload validation.
   */
  async approveAndExecute(
    id: string,
    options: { approvedByHuman: boolean; note?: string },
  ): Promise<ReleaseProposal> {
    if (!options.approvedByHuman) {
      throw new Error('HUMAN_APPROVAL_REQUIRED: Explicit human approval (approvedByHuman=true) is mandatory.');
    }
    const proposal = this.getProposal(id);
    if (proposal.status !== 'PENDING_APPROVAL') {
      throw new Error(`Proposal "${id}" is already ${proposal.status}`);
    }
    if (
      !proposal.requiresHumanApproval ||
      proposal.action === 'HOLD_AND_COLLECT_DATA' ||
      proposal.action === 'EXPERIMENT_COMPLETED'
    ) {
      throw new Error(
        `INVALID_ROLLOUT_PAYLOAD: Action "${proposal.action}" does not permit a Flagsmith mutation.`,
      );
    }

    const validated = validateExecutionPayload(proposal, this.cfg);
    const devKey = validated.devEnvironmentKey;
    const projectId = this.cfg.projectId!;

    let detail = '';

    if (proposal.action === 'ROLLOUT_WINNER') {
      if (validated.mode === 'experiment_complete' && validated.experimentId && validated.body) {
        // Double-check option belongs to feature before executing
        const featuresRes = await this.admin.request<{
          results?: Array<{
            id: number;
            name: string;
            multivariate_options?: Array<{ id: number; key: string | null; string_value: string | null }>;
          }>;
        }>(`projects/${projectId}/features/`);
        const feature = (featuresRes.results ?? []).find((f) => f.name === proposal.featureName);
        const option = feature?.multivariate_options?.find((o) => o.id === validated.body!.rollout_variant);
        if (!option) {
          throw new Error(
            `INVALID_ROLLOUT_PAYLOAD: rollout_variant ${validated.body.rollout_variant} does not belong to "${proposal.featureName}".`,
          );
        }

        await this.admin.request(
          `environments/${devKey}/experiments/${validated.experimentId}/complete/`,
          {
            method: 'POST',
            body: JSON.stringify(validated.body),
          },
        );
        detail = `Completed experiment #${validated.experimentId} with rollout_decision=variant (rollout_variant=${validated.body.rollout_variant}) in Development.`;
      } else {
        const targetVar = proposal.targetVariant ?? 'express_one_click';
        await this.admin.runCli(
          ['flag', 'update', proposal.featureName, '--enable', '--weight', `${targetVar}=100`],
          { environment: 'Development' },
        );
        detail = `Set ${proposal.featureName} ${targetVar} weight=100% via Flagsmith CLI in Development.`;
      }
    } else if (proposal.action === 'ROLLBACK_TO_CONTROL') {
      if (validated.mode === 'experiment_complete' && validated.experimentId && validated.body) {
        await this.admin.request(
          `environments/${devKey}/experiments/${validated.experimentId}/complete/`,
          {
            method: 'POST',
            body: JSON.stringify(validated.body),
          },
        );
        detail = `Rolled back experiment #${validated.experimentId} to control (rollout_decision=control) in Development.`;
      } else {
        await this.admin.runCli(
          ['flag', 'update', proposal.featureName, '--enable', '--value', 'control', '--weight', 'express_one_click=0'],
          { environment: 'Development' },
        );
        detail = `Rolled back ${proposal.featureName} to control (weight=0%) via Flagsmith CLI in Development.`;
      }
    } else if (proposal.action === 'DISABLE_FLAG') {
      await this.admin.runCli(['flag', 'disable', proposal.featureName], {
        environment: 'Development',
      });
      detail = `Disabled ${proposal.featureName} via Flagsmith CLI in Development.`;
    }

    let postFlagState: CliFlagSummary;
    let postEvalState: PostEvalSummary;
    try {
      postFlagState = await this.admin.getDevFlagViaCli(proposal.featureName);
      const evalRaw = await this.admin.runCli(
        [
          'eval',
          proposal.featureName,
          '--sdk-api-url',
          this.cfg.flagsmithBaseUrl,
          '--identity',
          SMOKE_VERIFICATION_IDENTITY,
          '--json',
        ],
        { environment: 'Development' },
      );
      postEvalState = JSON.parse(evalRaw) as PostEvalSummary;
    } catch (err) {
      throw new Error(
        `POST_EXECUTION_VERIFICATION_FAILED: ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    verifyPostExecutionStates(proposal, postFlagState, postEvalState);

    proposal.status = 'APPROVED_EXECUTED';
    proposal.decidedAt = new Date().toISOString();
    proposal.decisionNote = options.note || 'Approved via human confirmation gate';
    proposal.executionResult = {
      executedAt: new Date().toISOString(),
      detail: `${detail} Verified via flagsmith flag get + eval (${SMOKE_VERIFICATION_IDENTITY}).`,
      postFlagState,
      postEvalState,
    };

    return proposal;
  }
}
