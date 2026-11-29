import { Flag, Flagsmith } from '@flagsmith/nodejs';
import {
  assertDevelopmentOnly,
  CliFlagSummary,
  ExperimentResultsPayload,
  ExperimentSummary,
  FlagsmithAdminClient,
  GuardianConfig,
  loadConfig,
  redactSecrets,
} from '@release-guardian/shared';

export type TrafficSource = 'real_user' | 'simulated';

export interface CheckoutEvaluation {
  userId: string;
  trafficSource: TrafficSource;
  featureName: string;
  enabled: boolean;
  variant: string;
  value: string;
  reason: string;
  inExperiment: boolean;
  experimentId: number | null;
  experimentName: string | null;
  simulatedRegressionActive: boolean;
  errorSimulated: boolean;
  evaluatedAt: string;
}

export interface TrafficLogEntry {
  id: string;
  timestamp: string;
  userId: string;
  trafficSource: TrafficSource;
  variant: string;
  event: 'exposure' | 'conversion' | 'error';
  orderValue: number | null;
}

export interface TrafficBreakdown {
  exposures: number;
  conversions: number;
  errors: number;
  byVariant: Record<string, { exposures: number; conversions: number; errors: number }>;
}

export interface ExperimentLabState {
  environment: 'Development';
  experiment: ExperimentSummary | null;
  flagState: CliFlagSummary | null;
  flagStateError: string | null;
  regressionMode: boolean;
  localMetrics: {
    realUser: TrafficBreakdown;
    simulated: TrafficBreakdown;
  };
  recentLogs: TrafficLogEntry[];
  flagsmithResults: ExperimentResultsPayload | null;
}

function emptyBreakdown(): TrafficBreakdown {
  return {
    exposures: 0,
    conversions: 0,
    errors: 0,
    byVariant: {
      control: { exposures: 0, conversions: 0, errors: 0 },
      express_one_click: { exposures: 0, conversions: 0, errors: 0 },
    },
  };
}

export interface ExperimentLabAdminPort {
  ensureCleanCheckoutExperiment(options?: { forceFresh?: boolean }): Promise<{
    experiment: ExperimentSummary;
    featureId: number;
    variantOptionId: number;
  }>;
  listDevExperiments(): Promise<ExperimentSummary[]>;
  getDevExperiment(experimentId: number): Promise<ExperimentSummary>;
  getDevExperimentResults(experimentId: number): Promise<ExperimentResultsPayload | null>;
  refreshDevExperiment(experimentId: number): Promise<void>;
  getDevFlagViaCli(featureName: string): Promise<CliFlagSummary>;
}

export interface ExperimentLabSdkPort {
  getExperimentFlag(
    featureName: string,
    identifier: string,
    traits?: Record<string, unknown>,
  ): Promise<{ enabled: boolean; value: unknown; variant?: string; reason?: string; experiment?: { inExperiment?: boolean; id?: number; name?: string } }>;
  trackEvent(
    eventName: string,
    payload: {
      identifier: string;
      value?: number;
      traits?: Record<string, unknown>;
      metadata?: Record<string, unknown>;
    },
  ): void;
  flushEvents(): Promise<void>;
  close(): Promise<void>;
}

function isCheckoutExperiment(exp: ExperimentSummary): boolean {
  return typeof exp.feature === 'number' || exp.feature?.name === 'checkout_experience';
}

/**
 * Manages the FlagMart Checkout A/B experiment against self-hosted Flagsmith (Development only).
 * Clearly separates interactive real-user sessions from synthetic simulator traffic.
 */
export class ExperimentLabService {
  private readonly cfg: GuardianConfig;
  private readonly admin: ExperimentLabAdminPort;
  private client: ExperimentLabSdkPort | null = null;
  private regressionMode = false;
  private realUserMetrics: TrafficBreakdown = emptyBreakdown();
  private simulatedMetrics: TrafficBreakdown = emptyBreakdown();
  private recentLogs: TrafficLogEntry[] = [];
  private activeExperiment: ExperimentSummary | null = null;
  private activeExperimentId: number | null = null;

  constructor(
    cfg: GuardianConfig = loadConfig(),
    deps?: { admin?: ExperimentLabAdminPort; sdk?: ExperimentLabSdkPort },
  ) {
    this.cfg = cfg;
    this.admin = deps?.admin ?? new FlagsmithAdminClient(cfg);
    if (deps?.sdk) {
      this.client = deps.sdk;
    }
  }

  private getSdkClient(): ExperimentLabSdkPort {
    if (!this.client) {
      assertDevelopmentOnly('Development', this.cfg);
      if (!this.cfg.devEnvironmentKey) {
        throw new Error('FLAGSMITH_DEV_ENVIRONMENT_KEY is not configured in .env');
      }
      this.client = new Flagsmith({
        environmentKey: this.cfg.devEnvironmentKey,
        apiUrl: this.cfg.flagsmithApiUrl,
        enableEvents: true,
        eventProcessorConfig: {
          eventsApiUrl: this.cfg.eventsApiUrl,
          flushInterval: 2000,
          maxBuffer: 250,
        },
      }) as unknown as ExperimentLabSdkPort;
    }
    return this.client;
  }

  private recordMetric(
    source: TrafficSource,
    variant: string,
    kind: 'exposure' | 'conversion' | 'error',
    userId: string,
    orderValue: number | null = null,
  ): void {
    const bucket = source === 'real_user' ? this.realUserMetrics : this.simulatedMetrics;
    if (!bucket.byVariant[variant]) {
      bucket.byVariant[variant] = { exposures: 0, conversions: 0, errors: 0 };
    }
    if (kind === 'exposure') {
      bucket.exposures += 1;
      bucket.byVariant[variant].exposures += 1;
    } else if (kind === 'conversion') {
      bucket.conversions += 1;
      bucket.byVariant[variant].conversions += 1;
    } else {
      bucket.errors += 1;
      bucket.byVariant[variant].errors += 1;
    }

    this.recentLogs.unshift({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      timestamp: new Date().toISOString(),
      userId,
      trafficSource: source,
      variant,
      event: kind,
      orderValue,
    });
    if (this.recentLogs.length > 40) {
      this.recentLogs.length = 40;
    }
  }

  async ensureReady(forceFresh = false): Promise<ExperimentSummary> {
    const { experiment } = await this.admin.ensureCleanCheckoutExperiment({ forceFresh });
    this.activeExperiment = experiment;
    this.activeExperimentId = experiment.id;
    if (forceFresh) {
      this.realUserMetrics = emptyBreakdown();
      this.simulatedMetrics = emptyBreakdown();
      this.recentLogs = [];
    }
    return experiment;
  }

  setRegressionMode(enabled: boolean): { regressionMode: boolean } {
    this.regressionMode = enabled;
    return { regressionMode: this.regressionMode };
  }

  private async resolveExistingCheckoutExperiment(): Promise<{
    running: ExperimentSummary | null;
    latest: ExperimentSummary | null;
  }> {
    const experiments = await this.admin.listDevExperiments();
    const checkoutExps = experiments.filter(isCheckoutExperiment).sort((a, b) => b.id - a.id);
    const running = checkoutExps.find((e) => e.status === 'running') ?? null;
    const latest = running ?? checkoutExps[0] ?? null;
    return { running, latest };
  }

  private async requireRunningExperimentForSimulation(): Promise<ExperimentSummary> {
    const { running, latest } = await this.resolveExistingCheckoutExperiment();
    if (running) {
      this.activeExperiment = running;
      this.activeExperimentId = running.id;
      return running;
    }

    const candidate = latest ?? this.activeExperiment;
    if (candidate?.status === 'completed') {
      throw new Error(
        `NO_RUNNING_EXPERIMENT: Traffic simulation rejected because Experiment #${candidate.id} ("${candidate.name}") is already completed. Completed experiments are read-only; use Start Clean Experiment explicitly to create and start a new Development run.`,
      );
    }
    if (candidate) {
      throw new Error(
        `NO_RUNNING_EXPERIMENT: Traffic simulation rejected because Experiment #${candidate.id} has status "${candidate.status}" (not running). Start Clean Experiment explicitly in Development before simulating traffic.`,
      );
    }
    throw new Error(
      'NO_RUNNING_EXPERIMENT: Traffic simulation rejected because no running experiment exists in Development. Use Start Clean Experiment explicitly before simulating traffic.',
    );
  }

  /**
   * Evaluates `checkout_experience` for a user via Flagsmith's `getExperimentFlag`,
   * automatically recording a `$flag_exposure` event in Flagsmith when enrolled.
   * Never creates or starts an experiment silently.
   */
  async evaluateCheckout(userId: string, trafficSource: TrafficSource): Promise<CheckoutEvaluation> {
    const trimmedUser = userId.trim();
    if (!trimmedUser) {
      throw new Error('userId is required');
    }
    if (!this.activeExperiment) {
      const { latest } = await this.resolveExistingCheckoutExperiment().catch(() => ({ latest: null }));
      this.activeExperiment = latest;
      this.activeExperimentId = latest?.id ?? null;
    }

    const sdk = this.getSdkClient();
    const flag = await sdk.getExperimentFlag('checkout_experience', trimmedUser, {
      traffic_source: trafficSource,
    });
    const realFlag = flag instanceof Flag ? flag : null;

    const value = String(flag.value ?? 'control');
    const variant = String(realFlag?.variant ?? (value === 'express_one_click' ? 'express_one_click' : 'control'));
    const errorSimulated = this.regressionMode && variant === 'express_one_click' && flag.enabled;

    this.recordMetric(trafficSource, variant, 'exposure', trimmedUser);
    if (errorSimulated) {
      this.recordMetric(trafficSource, variant, 'error', trimmedUser);
    }

    return {
      userId: trimmedUser,
      trafficSource,
      featureName: 'checkout_experience',
      enabled: flag.enabled,
      variant,
      value,
      reason: realFlag?.reason ?? 'UNKNOWN',
      inExperiment: Boolean(realFlag?.experiment?.inExperiment),
      experimentId: realFlag?.experiment?.id ?? this.activeExperimentId,
      experimentName: realFlag?.experiment?.name ?? this.activeExperiment?.name ?? null,
      simulatedRegressionActive: this.regressionMode,
      errorSimulated,
      evaluatedAt: new Date().toISOString(),
    };
  }

  /**
   * Records a `checkout_completed` conversion event in Flagsmith via `trackEvent`.
   */
  async recordConversion(params: {
    userId: string;
    variant: string;
    trafficSource: TrafficSource;
    orderValue: number;
    flushImmediately?: boolean;
  }): Promise<{ ok: boolean }> {
    const sdk = this.getSdkClient();
    sdk.trackEvent('checkout_completed', {
      identifier: params.userId.trim(),
      value: params.orderValue,
      traits: { traffic_source: params.trafficSource },
      metadata: {
        traffic_source: params.trafficSource,
        variant: params.variant,
      },
    });
    this.recordMetric(params.trafficSource, params.variant, 'conversion', params.userId.trim(), params.orderValue);
    if (params.flushImmediately) {
      await sdk.flushEvents();
    }
    return { ok: true };
  }

  /**
   * Runs clearly-tagged synthetic traffic (`traffic_source: 'simulated'`) to populate Flagsmith's
   * Bayesian statistics engine with real exposure & conversion events.
   */
  async runTrafficSimulation(count = 40): Promise<{
    simulatedUsers: number;
    summary: Record<string, { exposures: number; conversions: number; errors: number }>;
    experimentId: number;
  }> {
    const clampedCount = Math.max(2, Math.min(200, Math.floor(count)));
    const exp = await this.requireRunningExperimentForSimulation();
    const sdk = this.getSdkClient();

    const batchSummary: Record<string, { exposures: number; conversions: number; errors: number }> = {
      control: { exposures: 0, conversions: 0, errors: 0 },
      express_one_click: { exposures: 0, conversions: 0, errors: 0 },
    };

    const batchPrefix = Date.now().toString(36);
    for (let i = 1; i <= clampedCount; i++) {
      const userId = `sim_${batchPrefix}_${i}`;
      const evalResult = await this.evaluateCheckout(userId, 'simulated');
      if (!batchSummary[evalResult.variant]) {
        batchSummary[evalResult.variant] = { exposures: 0, conversions: 0, errors: 0 };
      }
      batchSummary[evalResult.variant].exposures += 1;

      if (evalResult.errorSimulated) {
        batchSummary[evalResult.variant].errors += 1;
        // Under regression mode, express_one_click fails 75% of the time and drops conversion to ~8%
        if (i % 12 === 0) {
          await this.recordConversion({
            userId,
            variant: evalResult.variant,
            trafficSource: 'simulated',
            orderValue: 79,
          });
          batchSummary[evalResult.variant].conversions += 1;
        }
        continue;
      }

      // Healthy conversion behavior: control ~25%, express_one_click ~55%
      const conversionRate = evalResult.variant === 'express_one_click' ? 0.55 : 0.25;
      if (Math.random() < conversionRate) {
        await this.recordConversion({
          userId,
          variant: evalResult.variant,
          trafficSource: 'simulated',
          orderValue: evalResult.variant === 'express_one_click' ? 79 : 64,
        });
        batchSummary[evalResult.variant].conversions += 1;
      }
    }

    await sdk.flushEvents();
    await this.refreshFlagsmithResults();

    return {
      simulatedUsers: clampedCount,
      summary: batchSummary,
      experimentId: exp.id,
    };
  }

  async refreshFlagsmithResults(): Promise<ExperimentResultsPayload | null> {
    const sdk = this.getSdkClient();
    await sdk.flushEvents();

    const { latest } = await this.resolveExistingCheckoutExperiment();
    const exp = latest ?? this.activeExperiment;
    if (!exp) {
      throw new Error('NO_RUNNING_EXPERIMENT: No Development experiment exists to refresh results.');
    }
    this.activeExperiment = exp;
    this.activeExperimentId = exp.id;

    if (exp.status !== 'running') {
      return await this.admin.getDevExperimentResults(exp.id);
    }

    await this.admin.refreshDevExperiment(exp.id);

    for (let attempt = 0; attempt < 8; attempt++) {
      await new Promise((r) => setTimeout(r, 900));
      const results = await this.admin.getDevExperimentResults(exp.id);
      if (results && results.payload && results.as_of) {
        return results;
      }
    }
    return await this.admin.getDevExperimentResults(exp.id);
  }

  async getState(refreshResults = false): Promise<ExperimentLabState> {
    const { latest: summaryExp } = await this.resolveExistingCheckoutExperiment();
    const running = summaryExp
      ? await this.admin.getDevExperiment(summaryExp.id).catch(() => summaryExp)
      : null;

    this.activeExperiment = running;
    this.activeExperimentId = running?.id ?? null;

    let flagsmithResults: ExperimentResultsPayload | null = null;
    if (running) {
      if (refreshResults) {
        flagsmithResults = await this.refreshFlagsmithResults();
      } else {
        flagsmithResults = await this.admin.getDevExperimentResults(running.id).catch(() => null);
      }
    }

    let flagState: CliFlagSummary | null = null;
    let flagStateError: string | null = null;
    try {
      flagState = await this.admin.getDevFlagViaCli('checkout_experience');
    } catch (err) {
      flagStateError = redactSecrets(err instanceof Error ? err.message : String(err), this.cfg);
    }

    return {
      environment: 'Development',
      experiment: running,
      flagState,
      flagStateError,
      regressionMode: this.regressionMode,
      localMetrics: {
        realUser: this.realUserMetrics,
        simulated: this.simulatedMetrics,
      },
      recentLogs: this.recentLogs,
      flagsmithResults,
    };
  }

  async close(): Promise<void> {
    if (this.client) {
      await this.client.close();
      this.client = null;
    }
  }
}
