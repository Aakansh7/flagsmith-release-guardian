export function formatExperimentAllocation(lab: unknown): string;

export function getSimulationControlState(lab: unknown): {
  canSimulate: boolean;
  reason: string | null;
};

export function computeOverviewMetrics(
  lab: unknown,
  proposals: unknown[],
  scan: unknown,
): {
  activeExperimentCount: string;
  activeExperimentSub: string;
  warehouseExposuresText: string;
  warehouseExposuresSub: string;
  warehouseConversionsText: string;
  warehouseConversionsSub: string;
  errorsText: string;
  errorsSub: string;
  pendingApprovalsText: string;
  pendingApprovalsSub: string;
  flagsDetectedText: string;
  flagsDetectedSub: string;
};

export function getOverviewPipelineSteps(
  lab: unknown,
  proposals: unknown[],
  scan: unknown,
  statusData: unknown,
): Array<{
  step: string;
  statusText: string;
  detail: string;
  tone: 'success' | 'accent' | 'warning' | 'error' | 'neutral';
}>;

export function getFlagPilotGateChecks(proposal: unknown): Array<{
  label: string;
  passed: boolean;
  detail: string;
}>;

export function getProposalStatusPresentation(proposal: unknown): {
  label: string;
  pillClass: string;
};

export function formatOverviewHeroResult(lab: unknown): {
  eyebrow: string;
  experimentStatus: string;
  hypothesis: string;
  hasData: boolean;
  expressRatePct: string;
  expressFraction: string;
  controlRatePct: string;
  controlFraction: string;
  totalExposures: number;
  totalConversions: number;
  observationLabel: string;
  combinedTrafficDisclosure: string;
  bayesianDisclosure: string;
};

export function getProposalRecommendationSummary(proposal: unknown): {
  headline: string;
  detail: string;
  safetyFooter: string;
};

export function formatProposalConfidence(proposal: unknown): string;

export function getExperimentLifecycleNotice(lab: unknown): {
  visible: boolean;
  tone: 'info' | 'warning';
  title: string;
  detail: string;
  canStartClean: boolean;
};

export function getScannerClassificationMeta(classification: string): {
  pillClass: string;
  label: string;
  cleanupPolicy: string;
};

export interface DoctorCheckInput {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export function classifyDoctorReport(
  report: { checkedAt?: string; overall?: string; checks?: DoctorCheckInput[] } | null | undefined,
  lab?: unknown,
): {
  infraStatus: 'healthy' | 'degraded' | 'failing';
  overallLabel: string;
  overallPillClass: string;
  infraPassCount: number;
  infraTotalCount: number;
  infraChecks: DoctorCheckInput[];
  experimentCheck:
    | (DoctorCheckInput & {
        displayStatus: string;
        badgeLabel: string;
        pillClass: string;
        note: string | null;
      })
    | null;
};
