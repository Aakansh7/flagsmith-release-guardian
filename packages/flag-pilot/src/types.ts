export type FlagPilotAction =
  | 'ROLLOUT_WINNER'
  | 'ROLLBACK_TO_CONTROL'
  | 'DISABLE_FLAG'
  | 'EXPERIMENT_COMPLETED'
  | 'HOLD_AND_COLLECT_DATA';

export type ProposalStatus =
  | 'PENDING_APPROVAL'
  | 'APPROVED_EXECUTED'
  | 'REJECTED';

export interface ReleaseEvidence {
  featureName: string;
  flagEnabledInDev: boolean;
  experimentId: number | null;
  experimentName: string | null;
  experimentStatus: string | null;
  controlExposures: number;
  controlConversions: number;
  controlRate: number;
  variantExposures: number;
  variantConversions: number;
  variantRate: number;
  bayesianLift: number | null;
  chanceToWin: number | null;
  ciLow: number | null;
  ciHigh: number | null;
  localVariantErrors: number;
  localVariantExposures: number;
  localErrorRate: number;
  regressionMode?: boolean;
  recentAuditCount: number;
}

export interface PlannedExperimentRequest {
  method: 'POST' | 'CLI';
  endpointPath: string;
  environmentId: number | null;
  environmentName: 'Development';
  body?: {
    rollout_decision: 'variant' | 'control' | 'disable';
    rollout_variant?: number;
  };
}

export interface ReleaseProposal {
  id: string;
  createdAt: string;
  status: ProposalStatus;
  action: FlagPilotAction;
  environment: 'Development';
  featureName: string;
  targetVariant: string | null;
  targetVariantOptionId: number | null;
  reasoningSource: 'gemini' | 'deterministic_fallback';
  confidence: number | null;
  summary: string;
  rationale: string[];
  evidence: ReleaseEvidence;
  plannedCommands: string[];
  plannedRequest: PlannedExperimentRequest | null;
  requiresHumanApproval: boolean;
  decidedAt?: string;
  decisionNote?: string;
  executionResult?: {
    executedAt: string;
    detail: string;
    postFlagState: unknown;
    postEvalState?: unknown;
  };
}
