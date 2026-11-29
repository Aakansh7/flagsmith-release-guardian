import { ExperimentLabState } from '@release-guardian/experiment-lab';
import {
  CliFlagSummary,
  FlagsmithAdminClient,
  GuardianConfig,
  loadConfig,
  redactSecrets,
} from '@release-guardian/shared';
import { FlagPilotAction, PlannedExperimentRequest, ReleaseEvidence, ReleaseProposal } from './types.js';

export interface DeterministicDecision {
  action: FlagPilotAction;
  targetVariant: string | null;
  targetVariantOptionId: number | null;
  confidence: number | null;
  summary: string;
  rationale: string[];
  plannedCommands: string[];
  plannedRequest: PlannedExperimentRequest | null;
}

export interface ProposalContextMeta {
  devEnvironmentId: number | null;
  hasDevEnvironmentKey: boolean;
  expressVariantOptionId: number | null;
}

const MIN_EXPOSURES_PER_ARM = 30;
const MIN_BAYESIAN_CHANCE_TO_WIN = 0.9;

export function buildDeterministicDecision(
  ev: ReleaseEvidence,
  meta: ProposalContextMeta,
): DeterministicDecision {
  const envSegment = meta.hasDevEnvironmentKey ? '[REDACTED_DEV_ENV_KEY]' : '[MISSING_DEV_ENV_KEY]';

  // 0. Completed experiment -> explicit completed-state recommendation (never roll out or imply waiting for data)
  if (ev.experimentStatus === 'completed') {
    return {
      action: 'EXPERIMENT_COMPLETED',
      targetVariant: null,
      targetVariantOptionId: null,
      confidence: null,
      summary: `Experiment #${ev.experimentId ?? 'N/A'} ("${ev.experimentName ?? ev.featureName}") is already completed; no rollout or completion action can be recommended.`,
      rationale: [
        `Experiment #${ev.experimentId ?? 'N/A'} already has status "completed" (control=${ev.controlExposures}, express_one_click=${ev.variantExposures}).`,
        'A new clean experiment must be started in Development before collecting fresh traffic or running a new rollout analysis.',
      ],
      plannedCommands: [
        `flagsmith --json flag get ${ev.featureName}`,
        `flagsmith eval ${ev.featureName} --identity stable_smoke_user_01 --sdk-api-url http://localhost:8000 --json`,
      ],
      plannedRequest: null,
    };
  }

  // 1. Safety-first: Error spike on express_one_click -> immediate rollback recommendation
  if (ev.localVariantErrors >= 3 || (ev.localVariantExposures >= 4 && ev.localErrorRate >= 0.25)) {
    const pct = (ev.localErrorRate * 100).toFixed(1);
    const isRunningExp = Boolean(ev.experimentId && ev.experimentStatus === 'running');
    const endpointPath = isRunningExp
      ? `/api/v1/environments/${envSegment}/experiments/${ev.experimentId}/complete/`
      : `flagsmith flag update ${ev.featureName} --value control --enable`;
    const body = isRunningExp ? { rollout_decision: 'control' as const } : undefined;
    return {
      action: 'ROLLBACK_TO_CONTROL',
      targetVariant: 'control',
      targetVariantOptionId: null,
      confidence: null,
      summary: `Rollback checkout_experience to "control" in Development (${ev.localVariantErrors} errors / ${pct}% error rate on express_one_click).`,
      rationale: [
        `Observed ${ev.localVariantErrors} checkout errors across ${ev.localVariantExposures} express_one_click sessions (${pct}% error rate).`,
        `Flagsmith experiment #${ev.experimentId ?? 'N/A'} (${ev.experimentStatus ?? 'unknown'}) must protect user conversion stability.`,
        'Reverting Development rollout to control isolates the faulty variant immediately without touching Production.',
      ],
      plannedCommands: [
        isRunningExp ? `POST ${endpointPath} ${JSON.stringify(body)}` : `${endpointPath} (Development)`,
        `flagsmith --json flag get ${ev.featureName}`,
      ],
      plannedRequest: {
        method: isRunningExp ? 'POST' : 'CLI',
        endpointPath,
        environmentId: meta.devEnvironmentId,
        environmentName: 'Development',
        body,
      },
    };
  }

  // 2. Strict Rollout Gate: ALL seven evidence requirements must pass
  const missingRequirements: string[] = [];
  if (ev.experimentStatus !== 'running') {
    missingRequirements.push(`Experiment status must be "running" (current: ${ev.experimentStatus ?? 'none'}).`);
  }
  if (ev.controlExposures < MIN_EXPOSURES_PER_ARM) {
    missingRequirements.push(
      `Control exposures must be >= ${MIN_EXPOSURES_PER_ARM} (current: ${ev.controlExposures}).`,
    );
  }
  if (ev.variantExposures < MIN_EXPOSURES_PER_ARM) {
    missingRequirements.push(
      `Variant express_one_click exposures must be >= ${MIN_EXPOSURES_PER_ARM} (current: ${ev.variantExposures}).`,
    );
  }
  if (ev.chanceToWin === null) {
    missingRequirements.push('Flagsmith Bayesian chance_to_win is not yet available (must be >= 90.0%).');
  } else if (ev.chanceToWin < MIN_BAYESIAN_CHANCE_TO_WIN) {
    missingRequirements.push(
      `Flagsmith Bayesian chance_to_win must be >= 90.0% (current: ${(ev.chanceToWin * 100).toFixed(1)}%).`,
    );
  }
  if (ev.bayesianLift === null) {
    missingRequirements.push('Flagsmith Bayesian conversion lift is not yet available (must be strictly positive).');
  } else if (ev.bayesianLift <= 0) {
    missingRequirements.push(
      `Flagsmith Bayesian conversion lift must be strictly positive (current: ${(ev.bayesianLift * 100).toFixed(1)}%).`,
    );
  }
  if (ev.localVariantErrors !== 0) {
    missingRequirements.push(`Variant local errors must equal 0 (current: ${ev.localVariantErrors}).`);
  }
  if (ev.regressionMode || ev.localErrorRate > 0) {
    missingRequirements.push(
      `Regression guardrails must pass cleanly (regressionMode=${Boolean(ev.regressionMode)}, localErrorRate=${(ev.localErrorRate * 100).toFixed(1)}%).`,
    );
  }

  if (missingRequirements.length === 0 && ev.chanceToWin !== null && ev.bayesianLift !== null) {
    const variantIdDisplay = meta.expressVariantOptionId ?? '[MISSING_VARIANT_OPTION_ID]';
    const endpointPath = `/api/v1/environments/${envSegment}/experiments/${ev.experimentId}/complete/`;
    const body =
      meta.expressVariantOptionId !== null
        ? { rollout_decision: 'variant' as const, rollout_variant: meta.expressVariantOptionId }
        : undefined;
    const cmd = `POST ${endpointPath} {"rollout_decision":"variant","rollout_variant":${variantIdDisplay}}`;
    const winPct = (ev.chanceToWin * 100).toFixed(1);
    const liftPct = (ev.bayesianLift * 100).toFixed(1);

    return {
      action: 'ROLLOUT_WINNER',
      targetVariant: 'express_one_click',
      targetVariantOptionId: meta.expressVariantOptionId,
      confidence: Number(ev.chanceToWin.toFixed(3)),
      summary: `Roll out winning variant "express_one_click" in Development (${winPct}% Bayesian win probability, +${liftPct}% lift).`,
      rationale: [
        `control: ${ev.controlConversions}/${ev.controlExposures} (${(ev.controlRate * 100).toFixed(1)}%) vs express_one_click: ${ev.variantConversions}/${ev.variantExposures} (${(ev.variantRate * 100).toFixed(1)}%).`,
        `Flagsmith Bayesian engine reports +${liftPct}% lift with ${winPct}% chance to win across >= ${MIN_EXPOSURES_PER_ARM} exposures per arm.`,
        'All regression guardrails passed with 0 variant checkout errors.',
      ],
      plannedCommands: [
        cmd,
        `flagsmith --json flag get ${ev.featureName}`,
        `flagsmith eval ${ev.featureName} --identity stable_smoke_user_01 --sdk-api-url http://localhost:8000 --json`,
      ],
      plannedRequest: {
        method: 'POST',
        endpointPath,
        environmentId: meta.devEnvironmentId,
        environmentName: 'Development',
        body,
      },
    };
  }

  return {
    action: 'HOLD_AND_COLLECT_DATA',
    targetVariant: null,
    targetVariantOptionId: null,
    confidence: null,
    summary: `Hold "${ev.featureName}" in Development; rollout evidence requirements are not yet satisfied.`,
    rationale: [
      `Current Flagsmith warehouse sample: control=${ev.controlExposures}, express_one_click=${ev.variantExposures}, status=${ev.experimentStatus ?? 'none'}.`,
      ...missingRequirements,
    ],
    plannedCommands: [`flagsmith --json flag get ${ev.featureName}`],
    plannedRequest: null,
  };
}

async function refineWithGemini(
  apiKey: string,
  evidence: ReleaseEvidence,
  baseline: DeterministicDecision,
  cfg: GuardianConfig,
): Promise<{ summary: string; rationale: string[]; usedGemini: boolean }> {
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key=${encodeURIComponent(apiKey)}`;
  const prompt = [
    'You are FlagPilot, an AI feature flag release guardian.',
    'Given the real Flagsmith telemetry JSON below, write a concise 1-sentence executive summary and 2-3 bullet rationale strings.',
    'Do NOT invent numbers, confidence scores, or Bayesian probabilities, and do NOT change the recommended action.',
    `Recommended action: ${baseline.action} (targetVariant=${baseline.targetVariant ?? 'none'})`,
    `Evidence JSON: ${JSON.stringify(evidence)}`,
    'Respond strictly as JSON: {"summary":"...","rationale":["...","..."]}',
  ].join('\n');

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 8000);
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [{ parts: [{ text: prompt }] }],
        generationConfig: { responseMimeType: 'application/json', temperature: 0.2 },
      }),
    });
    clearTimeout(timer);

    if (!res.ok) {
      return { summary: baseline.summary, rationale: baseline.rationale, usedGemini: false };
    }
    const body = (await res.json()) as {
      candidates?: Array<{ content?: { parts?: Array<{ text?: string }> } }>;
    };
    const rawText = body.candidates?.[0]?.content?.parts?.[0]?.text;
    if (!rawText) {
      return { summary: baseline.summary, rationale: baseline.rationale, usedGemini: false };
    }
    const parsed = JSON.parse(rawText) as { summary?: string; rationale?: string[] };
    if (typeof parsed.summary === 'string' && Array.isArray(parsed.rationale) && parsed.rationale.length > 0) {
      return {
        summary: redactSecrets(parsed.summary, cfg),
        rationale: parsed.rationale.map((r) => redactSecrets(String(r), cfg)),
        usedGemini: true,
      };
    }
  } catch {
    // Seamless deterministic fallback on network/quota/timeout error
  }

  return { summary: baseline.summary, rationale: baseline.rationale, usedGemini: false };
}

/**
 * Gathers live Flagsmith flag state, experiment results, audit logs, and ExperimentLab telemetry
 * to generate a human-approved release proposal.
 */
export async function analyzeReleaseState(
  labState: ExperimentLabState,
  cfg: GuardianConfig = loadConfig(),
): Promise<ReleaseProposal> {
  const admin = new FlagsmithAdminClient(cfg);
  const [flagState, auditLogs, envs] = await Promise.all([
    admin.getDevFlagViaCli('checkout_experience'),
    admin.listAuditLogs(10).catch(() => []),
    admin.listEnvironments().catch(() => []),
  ]);

  const devEnv = envs.find((e) => e.name.toLowerCase() === 'development') ?? null;
  const expressOption = (flagState.variants ?? []).find(
    (v) => v.key === 'express_one_click' || v.value === 'express_one_click',
  );

  const metric = labState.flagsmithResults?.payload?.metrics?.[0];
  const controlStats = metric?.variants?.control ?? { n: 0, sum: 0 };
  const variantStats = metric?.variants?.express_one_click ?? { n: 0, sum: 0 };
  const inference = metric?.inference?.express_one_click ?? null;

  const localVariantErrors =
    (labState.localMetrics.realUser.byVariant.express_one_click?.errors ?? 0) +
    (labState.localMetrics.simulated.byVariant.express_one_click?.errors ?? 0);
  const localVariantExposures =
    (labState.localMetrics.realUser.byVariant.express_one_click?.exposures ?? 0) +
    (labState.localMetrics.simulated.byVariant.express_one_click?.exposures ?? 0);

  const evidence: ReleaseEvidence = {
    featureName: 'checkout_experience',
    flagEnabledInDev: flagState.enabled,
    experimentId: labState.experiment?.id ?? null,
    experimentName: labState.experiment?.name ?? null,
    experimentStatus: labState.experiment?.status ?? null,
    controlExposures: controlStats.n,
    controlConversions: controlStats.sum,
    controlRate: controlStats.n > 0 ? controlStats.sum / controlStats.n : 0,
    variantExposures: variantStats.n,
    variantConversions: variantStats.sum,
    variantRate: variantStats.n > 0 ? variantStats.sum / variantStats.n : 0,
    bayesianLift: inference?.lift ?? null,
    chanceToWin: inference?.chance_to_win ?? null,
    ciLow: inference?.ci_low ?? null,
    ciHigh: inference?.ci_high ?? null,
    localVariantErrors,
    localVariantExposures,
    localErrorRate: localVariantExposures > 0 ? localVariantErrors / localVariantExposures : 0,
    regressionMode: Boolean(labState.regressionMode),
    recentAuditCount: auditLogs.length,
  };

  const baseline = buildDeterministicDecision(evidence, {
    devEnvironmentId: devEnv?.id ?? null,
    hasDevEnvironmentKey: Boolean(cfg.devEnvironmentKey && cfg.devEnvironmentKey.trim().length > 0),
    expressVariantOptionId: typeof expressOption?.id === 'number' ? expressOption.id : null,
  });
  let summary = baseline.summary;
  let rationale = baseline.rationale;
  let reasoningSource: 'gemini' | 'deterministic_fallback' = 'deterministic_fallback';

  if (cfg.geminiApiKey) {
    const geminiOut = await refineWithGemini(cfg.geminiApiKey, evidence, baseline, cfg);
    summary = geminiOut.summary;
    rationale = geminiOut.rationale;
    reasoningSource = geminiOut.usedGemini ? 'gemini' : 'deterministic_fallback';
  }

  return {
    id: `prop_${Date.now().toString(36)}`,
    createdAt: new Date().toISOString(),
    status: 'PENDING_APPROVAL',
    action: baseline.action,
    environment: 'Development',
    featureName: 'checkout_experience',
    targetVariant: baseline.targetVariant,
    targetVariantOptionId: baseline.targetVariantOptionId,
    reasoningSource,
    confidence: baseline.confidence,
    summary,
    rationale,
    evidence,
    plannedCommands: baseline.plannedCommands,
    plannedRequest: baseline.plannedRequest,
    requiresHumanApproval:
      baseline.action !== 'HOLD_AND_COLLECT_DATA' && baseline.action !== 'EXPERIMENT_COMPLETED',
  };
}
