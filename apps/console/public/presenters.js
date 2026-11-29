/**
 * Pure presentation helpers shared by the Flagsmith Release Guardian web console
 * and automated console accuracy tests.
 */

function formatEnvDefaultAllocation(flagState) {
  if (!flagState.enabled) {
    const defVal = flagState.value ?? 'control';
    return `Disabled in Development (all traffic -> ${String(defVal)})`;
  }

  const variants = Array.isArray(flagState.variants) ? flagState.variants : [];
  if (variants.length === 0) {
    return `100% ${String(flagState.value ?? 'control')} (no weighted treatment variants)`;
  }

  const sumVariantWeights = variants.reduce((acc, v) => acc + Number(v.weight || 0), 0);
  const controlWeight = Math.max(0, Math.round((100 - sumVariantWeights) * 10) / 10);
  const controlName = String(flagState.value ?? 'control');

  const parts = [`${controlWeight}% ${controlName}`];
  for (const v of variants) {
    const label = String(v.key || v.value || `variant_${v.id}`);
    parts.push(`${Number(v.weight || 0)}% ${label}`);
  }

  const isFullTreatmentRollout =
    controlWeight === 0 && variants.length === 1 && Number(variants[0].weight) === 100;
  return isFullTreatmentRollout
    ? `${parts.join(' · ')} (100% Rollout)`
    : parts.join(' · ');
}

function formatExperimentRolloutSplit(lab) {
  const exp = lab?.experiment;
  const rollout = exp?.experiment_rollout;
  if (!rollout || typeof rollout !== 'object') {
    return null;
  }
  if (rollout.enabled === false) {
    return 'Disabled in experiment rollout';
  }

  const mvValues = Array.isArray(rollout.multivariate_feature_state_values)
    ? rollout.multivariate_feature_state_values
    : [];
  const featureOptions = Array.isArray(exp?.feature?.multivariate_options)
    ? exp.feature.multivariate_options
    : [];
  const flagVariants = Array.isArray(lab?.flagState?.variants) ? lab.flagState.variants : [];

  const baselineLabel = String(
    rollout.feature_state_value?.value ??
      exp?.feature?.initial_value ??
      lab?.flagState?.value ??
      'control',
  );

  if (mvValues.length === 0) {
    return `100% ${baselineLabel}`;
  }

  const sumPct = mvValues.reduce((acc, item) => acc + Number(item.percentage_allocation || 0), 0);
  const controlPct = Math.max(0, Math.round((100 - sumPct) * 10) / 10);
  const parts = [`${controlPct}% ${baselineLabel}`];

  for (const item of mvValues) {
    const optId = Number(item.multivariate_feature_option);
    const optMatch =
      featureOptions.find((o) => Number(o.id) === optId) ??
      flagVariants.find((v) => Number(v.id) === optId);
    const label = String(optMatch?.key || optMatch?.string_value || optMatch?.value || `variant_${optId}`);
    parts.push(`${Number(item.percentage_allocation || 0)}% ${label}`);
  }

  const pctEnrolled = Number(rollout.rollout_percentage);
  const baseText = parts.join(' · ');
  return Number.isFinite(pctEnrolled) && pctEnrolled < 100
    ? `${baseText} (${pctEnrolled}% enrolled)`
    : baseText;
}

export function formatExperimentAllocation(lab) {
  if (!lab) {
    return 'Allocation unavailable (Experiment state not loaded)';
  }

  const exp = lab.experiment ?? null;
  const expSplit = exp?.status === 'running' ? formatExperimentRolloutSplit(lab) : null;
  const hasFlagState = Boolean(!lab.flagStateError && lab.flagState);
  const envDefaultText = hasFlagState ? formatEnvDefaultAllocation(lab.flagState) : null;

  if (expSplit) {
    if (envDefaultText && envDefaultText !== expSplit) {
      return `Experiment split: ${expSplit} · Env default: ${envDefaultText}`;
    }
    return `Experiment split: ${expSplit}`;
  }

  if (exp?.status === 'running' && hasFlagState && Number(lab.flagState?.segment_overrides || 0) > 0) {
    return `Env default: ${envDefaultText} (experiment segment override active)`;
  }

  if (lab.flagStateError) {
    return 'Allocation unavailable (Flagsmith lookup error)';
  }
  if (!lab.flagState) {
    return 'Allocation unavailable (Flagsmith flag state missing)';
  }
  return envDefaultText;
}

export function getSimulationControlState(lab) {
  const exp = lab?.experiment ?? null;
  if (exp && exp.status === 'running') {
    return { canSimulate: true, reason: null };
  }
  if (exp && exp.status === 'completed') {
    return {
      canSimulate: false,
      reason: `Simulation disabled: Experiment #${exp.id} is completed. Traffic simulation requires an explicitly running experiment in Development (use Start Clean Experiment to begin a new run).`,
    };
  }
  if (exp) {
    return {
      canSimulate: false,
      reason: `Simulation disabled: Experiment #${exp.id} has status "${exp.status}" (not running).`,
    };
  }
  return {
    canSimulate: false,
    reason: 'Simulation disabled: No running experiment exists in Development. Use Start Clean Experiment first.',
  };
}

export function computeOverviewMetrics(lab, proposals, scan) {
  const exp = lab?.experiment ?? null;
  const metric = lab?.flagsmithResults?.payload?.metrics?.[0];
  const ctrl = metric?.variants?.control ?? { n: 0, sum: 0 };
  const expr = metric?.variants?.express_one_click ?? { n: 0, sum: 0 };
  const whExposures = Number(ctrl.n || 0) + Number(expr.n || 0);
  const whConversions = Number(ctrl.sum || 0) + Number(expr.sum || 0);
  const hasWarehouseData = Boolean(metric?.variants);

  const realExp = Number(lab?.localMetrics?.realUser?.exposures || 0);
  const simExp = Number(lab?.localMetrics?.simulated?.exposures || 0);

  const pendingApprovals = (proposals || []).filter(
    (p) => p.status === 'PENDING_APPROVAL' && Boolean(p.requiresHumanApproval),
  ).length;
  const totalErrs =
    Number(lab?.localMetrics?.realUser?.errors || 0) +
    Number(lab?.localMetrics?.simulated?.errors || 0);

  let activeExpSub = 'No experiment found';
  if (exp) {
    activeExpSub =
      exp.status === 'running'
        ? `${exp.name} (running)`
        : `${exp.name} (${exp.status} — not running)`;
  }

  const flags = Array.isArray(scan?.flags) ? scan.flags : [];
  const cleanupCandidates = flags.filter((f) => f.classification === 'CANDIDATE_CLEANUP').length;

  return {
    activeExperimentCount: exp && exp.status === 'running' ? '1' : '0',
    activeExperimentSub: activeExpSub,
    warehouseExposuresText: hasWarehouseData ? String(whExposures) : '—',
    warehouseExposuresSub: hasWarehouseData
      ? `Combined (real + sim): control ${ctrl.n} · express ${expr.n}`
      : 'Warehouse metrics unavailable',
    warehouseConversionsText: hasWarehouseData ? String(whConversions) : '—',
    warehouseConversionsSub: hasWarehouseData
      ? whExposures > 0
        ? `${((whConversions / whExposures) * 100).toFixed(1)}% warehouse rate (real ${realExp} / sim ${simExp} this session)`
        : '0% warehouse rate'
      : 'Warehouse metrics unavailable',
    errorsText: String(totalErrs),
    errorsSub: lab?.regressionMode
      ? 'Error spike toggle active'
      : totalErrs > 0
        ? 'Errors observed this session'
        : 'No active session errors',
    pendingApprovalsText: String(pendingApprovals),
    pendingApprovalsSub: pendingApprovals > 0 ? 'Awaiting human review' : 'Queue clear',
    flagsDetectedText: scan ? String(flags.length) : '—',
    flagsDetectedSub: scan
      ? `${scan.filesScanned} files scanned · ${cleanupCandidates} cleanup-eligible`
      : 'Pending scan',
  };
}

export function getOverviewPipelineSteps(lab, proposals, scan, statusData) {
  const exp = lab?.experiment ?? null;
  const metric = lab?.flagsmithResults?.payload?.metrics?.[0];
  const ctrlN = Number(metric?.variants?.control?.n || 0);
  const exprN = Number(metric?.variants?.express_one_click?.n || 0);
  const inf = metric?.inference?.express_one_click ?? null;

  const latestProp = Array.isArray(proposals) && proposals.length > 0 ? proposals[0] : null;
  const prodLocked = statusData?.config?.productionLocked !== false;
  const primaryFlag = Array.isArray(scan?.flags) ? scan.flags[0] : null;

  return [
    {
      step: '1. Experiment',
      statusText: exp ? `#${exp.id} · ${String(exp.status).toUpperCase()}` : 'Not Started',
      detail: formatExperimentAllocation(lab),
      tone: exp?.status === 'running' ? 'success' : exp?.status === 'completed' ? 'accent' : 'warning',
    },
    {
      step: '2. Warehouse Evidence',
      statusText: metric ? `${ctrlN + exprN} Exposures` : 'No Warehouse Data',
      detail: inf
        ? `Win ${(inf.chance_to_win * 100).toFixed(1)}% · Lift +${(inf.lift * 100).toFixed(1)}%`
        : metric
          ? `control ${ctrlN}/30 · express ${exprN}/30 · Bayesian inference unavailable`
          : 'Run traffic or refresh warehouse',
      tone: inf && inf.chance_to_win >= 0.9 && ctrlN >= 30 && exprN >= 30 ? 'success' : 'neutral',
    },
    {
      step: '3. Human Gate',
      statusText: latestProp ? latestProp.action : 'Ready to Analyze',
      detail: latestProp
        ? `${getProposalStatusPresentation(latestProp).label} (${latestProp.reasoningSource === 'gemini' ? 'Gemini' : 'Deterministic'})`
        : 'Run Release Agent before any rollout',
      tone:
        latestProp?.action === 'ROLLBACK_TO_CONTROL'
          ? 'error'
          : latestProp?.status === 'APPROVED_EXECUTED'
            ? 'success'
            : latestProp?.requiresHumanApproval
              ? 'warning'
              : 'neutral',
    },
    {
      step: '4. Safety & Cleanup',
      statusText: prodLocked ? 'Production Locked' : 'Unlocked',
      detail: primaryFlag
        ? `${primaryFlag.flagName}: ${primaryFlag.classification}`
        : 'Dev-only mutations · Flag scan pending',
      tone: primaryFlag?.classification === 'HEALTHY_EXPERIMENT' ? 'success' : 'accent',
    },
  ];
}

export function getFlagPilotGateChecks(proposal) {
  const ev = proposal?.evidence || {};
  const statusOk = ev.experimentStatus === 'running';
  const ctrlOk = Number(ev.controlExposures || 0) >= 30;
  const varOk = Number(ev.variantExposures || 0) >= 30;
  const winOk = typeof ev.chanceToWin === 'number' && ev.chanceToWin >= 0.9;
  const liftOk = typeof ev.bayesianLift === 'number' && ev.bayesianLift > 0;
  const errOk = Number(ev.localVariantErrors || 0) === 0;
  const guardrailOk = !ev.regressionMode && Number(ev.localErrorRate || 0) === 0;

  return [
    {
      label: 'Experiment Running',
      passed: statusOk,
      detail: `status=${ev.experimentStatus ?? 'none'}`,
    },
    {
      label: 'Control >= 30',
      passed: ctrlOk,
      detail: `${Number(ev.controlExposures || 0)}/30`,
    },
    {
      label: 'Variant >= 30',
      passed: varOk,
      detail: `${Number(ev.variantExposures || 0)}/30`,
    },
    {
      label: 'Win Prob >= 90%',
      passed: winOk,
      detail: typeof ev.chanceToWin === 'number' ? `${(ev.chanceToWin * 100).toFixed(1)}%` : 'Unavailable',
    },
    {
      label: 'Positive Lift',
      passed: liftOk,
      detail: typeof ev.bayesianLift === 'number' ? `${(ev.bayesianLift * 100).toFixed(1)}%` : 'Unavailable',
    },
    {
      label: '0 Variant Errors',
      passed: errOk,
      detail: `${Number(ev.localVariantErrors || 0)} errors`,
    },
    {
      label: 'Guardrail Clean',
      passed: guardrailOk,
      detail: ev.regressionMode ? 'Spike Active' : 'Healthy',
    },
  ];
}

export function getProposalStatusPresentation(proposal) {
  if (proposal?.action === 'EXPERIMENT_COMPLETED') {
    return { label: 'COMPLETED · READ ONLY', pillClass: 'pill-neutral' };
  }
  if (proposal?.action === 'HOLD_AND_COLLECT_DATA') {
    return { label: 'HOLD · COLLECT DATA', pillClass: 'pill-warning' };
  }
  if (proposal?.status === 'APPROVED_EXECUTED') {
    return { label: 'APPROVED · EXECUTED', pillClass: 'pill-success' };
  }
  if (proposal?.status === 'REJECTED') {
    return { label: 'REJECTED', pillClass: 'pill-error' };
  }
  if (proposal?.status === 'PENDING_APPROVAL' && proposal?.requiresHumanApproval) {
    return { label: 'PENDING APPROVAL', pillClass: 'pill-warning' };
  }
  return { label: String(proposal?.status ?? 'READ ONLY'), pillClass: 'pill-neutral' };
}

export function formatOverviewHeroResult(lab) {
  const exp = lab?.experiment ?? null;
  const metric = lab?.flagsmithResults?.payload?.metrics?.[0];
  const ctrl = metric?.variants?.control ?? { n: 0, sum: 0 };
  const expr = metric?.variants?.express_one_click ?? { n: 0, sum: 0 };
  const inf = metric?.inference?.express_one_click ?? null;

  const ctrlN = Number(ctrl.n || 0);
  const ctrlConv = Number(ctrl.sum || 0);
  const exprN = Number(expr.n || 0);
  const exprConv = Number(expr.sum || 0);
  const totalExposures = ctrlN + exprN;
  const totalConversions = ctrlConv + exprConv;

  const ctrlRatePct = ctrlN > 0 ? ((ctrlConv / ctrlN) * 100).toFixed(1) : '0.0';
  const exprRatePct = exprN > 0 ? ((exprConv / exprN) * 100).toFixed(1) : '0.0';
  const hasBayesian = Boolean(inf && typeof inf.chance_to_win === 'number');

  const eyebrow = exp
    ? `EXPERIMENT #${exp.id} · DEVELOPMENT WAREHOUSE`
    : 'NO EXPERIMENT · DEVELOPMENT WAREHOUSE';

  const observationLabel =
    totalExposures === 0
      ? 'No warehouse data yet'
      : Number(exprRatePct) > Number(ctrlRatePct)
        ? 'Higher observed conversion'
        : Number(exprRatePct) < Number(ctrlRatePct)
          ? 'Lower observed conversion'
          : 'Equal observed conversion';

  const bayesianDisclosure = hasBayesian
    ? `Flagsmith Bayesian win probability: ${(inf.chance_to_win * 100).toFixed(1)}% (+${((inf.lift ?? 0) * 100).toFixed(1)}% lift).`
    : `Bayesian inference is unavailable for ${exp ? `Experiment #${exp.id}` : 'this experiment'} (not statistically established).`;

  return {
    eyebrow,
    experimentStatus: exp?.status ? String(exp.status).toUpperCase() : 'NONE',
    hypothesis:
      exp?.hypothesis ||
      'express_one_click reduces checkout friction and lifts checkout_completed conversion over control.',
    hasData: Boolean(metric?.variants),
    expressRatePct: exprRatePct,
    expressFraction: `${exprConv}/${exprN}`,
    controlRatePct: ctrlRatePct,
    controlFraction: `${ctrlConv}/${ctrlN}`,
    totalExposures,
    totalConversions,
    observationLabel,
    combinedTrafficDisclosure: `${totalExposures} warehouse exposures · ${totalConversions} conversions · Development warehouse combines real_user and simulated traffic`,
    bayesianDisclosure,
  };
}

export function getProposalRecommendationSummary(proposal) {
  const ev = proposal?.evidence || {};
  const bayesianUnavailable = ev.chanceToWin === null || ev.chanceToWin === undefined;

  if (proposal?.action === 'EXPERIMENT_COMPLETED') {
    return {
      headline: 'No new rollout recommended',
      detail: bayesianUnavailable
        ? `Experiment #${ev.experimentId ?? 'N/A'} is already completed. Bayesian inference is unavailable, so the agent cannot establish that all strict rollout conditions are satisfied.`
        : `Experiment #${ev.experimentId ?? 'N/A'} is already completed. Start a clean experiment in Development before requesting a new rollout analysis.`,
      safetyFooter: 'No mutation controls enabled · Production permanently protected',
    };
  }
  if (proposal?.action === 'HOLD_AND_COLLECT_DATA') {
    return {
      headline: 'Hold current configuration and collect more evidence',
      detail: bayesianUnavailable
        ? 'Bayesian inference is unavailable or strict rollout sample/guardrail thresholds are not yet met.'
        : 'One or more of the seven rollout safety gates are not yet satisfied.',
      safetyFooter: 'No mutation controls enabled · Production permanently protected',
    };
  }
  if (proposal?.action === 'ROLLBACK_TO_CONTROL') {
    return {
      headline: 'Rollback to control recommended in Development',
      detail: proposal.summary,
      safetyFooter: 'Explicit human approval required · Production permanently protected',
    };
  }
  return {
    headline: `Rollout "${proposal?.targetVariant ?? 'express_one_click'}" recommended in Development`,
    detail: proposal?.summary ?? '',
    safetyFooter: 'Explicit human approval required · Production permanently protected',
  };
}

export function formatProposalConfidence(proposal) {
  if (typeof proposal?.confidence === 'number') {
    return `Bayesian ${(proposal.confidence * 100).toFixed(0)}%`;
  }
  if (proposal?.action === 'EXPERIMENT_COMPLETED') return 'Completed State';
  if (proposal?.action === 'ROLLBACK_TO_CONTROL') return 'Guardrail Trigger';
  return 'Rule-Gated';
}

export function getExperimentLifecycleNotice(lab) {
  const exp = lab?.experiment ?? null;
  if (!exp) {
    return {
      visible: true,
      tone: 'warning',
      title: 'No Experiment Configured in Development',
      detail:
        'No experiment currently exists in Development. Click Start Clean Experiment when ready to launch a 50/50 test.',
      canStartClean: true,
    };
  }
  if (exp.status === 'running') {
    return {
      visible: false,
      tone: 'info',
      title: '',
      detail: '',
      canStartClean: false,
    };
  }
  if (exp.status === 'completed') {
    const decision = exp.rollout_decision ? ` (${exp.rollout_decision})` : '';
    return {
      visible: true,
      tone: 'info',
      title: `Experiment #${exp.id} Is Completed — Read-Only Historical State`,
      detail: `${exp.name} is completed${decision}. Historical warehouse evidence remains preserved below and is ready for read-only inspection in Release Agent.`,
      canStartClean: true,
    };
  }
  return {
    visible: true,
    tone: 'warning',
    title: `Experiment #${exp.id} Status: ${String(exp.status).toUpperCase()}`,
    detail: `${exp.name} is currently "${exp.status}". Start a clean experiment in Development to collect fresh split traffic.`,
    canStartClean: true,
  };
}

export function getScannerClassificationMeta(classification) {
  switch (classification) {
    case 'HEALTHY_EXPERIMENT':
      return {
        pillClass: 'pill-success',
        label: 'HEALTHY_EXPERIMENT',
        cleanupPolicy: 'Blocked: active experiment running',
      };
    case 'ACTIVE_CODE_REFERENCE':
      return {
        pillClass: 'pill-accent',
        label: 'ACTIVE_CODE_REFERENCE',
        cleanupPolicy: 'Blocked: referenced in repository code',
      };
    case 'PRODUCTION_DEPENDENCY':
      return {
        pillClass: 'pill-warning',
        label: 'PRODUCTION_DEPENDENCY',
        cleanupPolicy: 'Blocked: Production enabled/configured (read-only)',
      };
    case 'CANDIDATE_CLEANUP':
      return {
        pillClass: 'pill-neutral',
        label: 'CANDIDATE_CLEANUP',
        cleanupPolicy: 'Eligible for manual Dev cleanup ONLY (human approval required)',
      };
    case 'NEEDS_REVIEW':
    default:
      return {
        pillClass: 'pill-error',
        label: 'NEEDS_REVIEW',
        cleanupPolicy: 'Blocked: manual verification required',
      };
  }
}

export function classifyDoctorReport(report, lab) {
  const checks = Array.isArray(report?.checks) ? report.checks : [];
  const infraChecks = [];
  let experimentCheck = null;

  for (const check of checks) {
    if (check.id === 'experiment_readiness') {
      const exp = lab?.experiment ?? null;
      const detail = String(check.detail || '');
      const hasKeyedVariants =
        detail.includes('keyed variants=') && !detail.includes('keyed variants=none');
      const noActiveRunExpected =
        check.status === 'warn' &&
        hasKeyedVariants &&
        detail.includes('active experiment=none running') &&
        exp?.status === 'completed';

      experimentCheck = {
        ...check,
        displayStatus: noActiveRunExpected ? 'completed' : check.status,
        badgeLabel: noActiveRunExpected ? 'COMPLETED' : String(check.status || 'info').toUpperCase(),
        pillClass: noActiveRunExpected
          ? 'pill-accent'
          : check.status === 'pass'
            ? 'pill-success'
            : check.status === 'warn'
              ? 'pill-warning'
              : 'pill-error',
        note: noActiveRunExpected
          ? `Experiment #${exp.id} is completed (idle state expected — not an infrastructure failure).`
          : null,
      };
    } else {
      infraChecks.push(check);
    }
  }

  const hasInfraFail = infraChecks.some((c) => c.status === 'fail');
  const hasInfraWarn = infraChecks.some((c) => c.status === 'warn');
  const expIsFailing = experimentCheck?.status === 'fail';

  let infraStatus = 'healthy';
  let overallLabel = 'INFRASTRUCTURE HEALTHY';
  let overallPillClass = 'pill-success';

  if (hasInfraFail || expIsFailing) {
    infraStatus = 'failing';
    overallLabel = 'INFRASTRUCTURE FAILING';
    overallPillClass = 'pill-error';
  } else if (hasInfraWarn) {
    infraStatus = 'degraded';
    overallLabel = 'INFRASTRUCTURE DEGRADED';
    overallPillClass = 'pill-warning';
  } else if (experimentCheck && experimentCheck.status === 'warn' && experimentCheck.displayStatus !== 'completed') {
    infraStatus = 'degraded';
    overallLabel = 'FLAG SETUP WARNING';
    overallPillClass = 'pill-warning';
  }

  const infraPassCount = infraChecks.filter((c) => c.status === 'pass').length;
  return {
    infraStatus,
    overallLabel,
    overallPillClass,
    infraPassCount,
    infraTotalCount: infraChecks.length,
    infraChecks,
    experimentCheck,
  };
}
