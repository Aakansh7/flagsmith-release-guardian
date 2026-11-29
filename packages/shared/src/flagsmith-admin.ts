import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { assertDevelopmentOnly, GuardianConfig, loadConfig, redactSecrets } from './config.js';

const execFileAsync = promisify(execFile);

export interface SafeEnvironmentSummary {
  id: number;
  name: string;
  hasKey: boolean;
  isProductionLocked: boolean;
}

export interface CliFlagSummary {
  feature: string;
  type: string;
  description: string | null;
  enabled: boolean;
  value: unknown;
  segment_overrides: number;
  identity_overrides: number;
  variants?: Array<{ id: number; value: unknown; weight: number; key: string | null }>;
}

export interface AuditLogSummary {
  id: number;
  created_date: string;
  log: string;
  author: { email?: string; first_name?: string; last_name?: string } | null;
  environment: { id: number; name: string } | null;
  related_object_type: string | null;
  related_object_id: number | null;
}

export interface ExperimentRolloutConfig {
  enabled?: boolean;
  rollout_percentage?: number;
  feature_state_value?: { type?: string; value?: unknown } | null;
  multivariate_feature_state_values?: Array<{
    multivariate_feature_option: number;
    percentage_allocation: number;
  }>;
}

export interface ExperimentSummary {
  id: number;
  feature:
    | number
    | {
        id: number;
        name: string;
        initial_value?: unknown;
        multivariate_options?: Array<{
          id: number;
          key?: string | null;
          string_value?: string | null;
        }>;
      };
  name: string;
  hypothesis: string | null;
  status: string;
  started_at: string | null;
  ended_at: string | null;
  rollout_decision: string | null;
  rollout_variant: number | null;
  experiment_rollout?: ExperimentRolloutConfig | null;
}

export function extractExperimentFeatureId(exp: ExperimentSummary): number {
  return typeof exp.feature === 'number' ? exp.feature : exp.feature.id;
}

export interface ExperimentResultsPayload {
  as_of: string | null;
  last_error_at: string | null;
  refresh_requested_at: string | null;
  is_final: boolean;
  payload: {
    srm_p_value: number | null;
    metrics: Array<{
      metric_id: number;
      variants: Record<string, { n: number; sum: number; sum_squares: number }>;
      inference: Record<
        string,
        { lift: number; ci_low: number; ci_high: number; chance_to_win: number } | null
      >;
    }>;
  } | null;
}

/**
 * Computes the Flagsmith CLI host-scoped env var name, e.g. `FLAGSMITH_API_KEY_localhost_8000`.
 */
export function getHostScopedApiKeyVar(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  const hostPart = parsed.host.replace(/[^a-zA-Z0-9]/g, '_');
  return `FLAGSMITH_API_KEY_${hostPart}`;
}

/**
 * Wrapper around Flagsmith's Management REST API and Go v2 CLI (`flagsmith`).
 * Enforces Development-only mutations and redacts secrets from all outputs.
 */
export class FlagsmithAdminClient {
  constructor(private readonly cfg: GuardianConfig = loadConfig()) {}

  private get adminHeaders(): Record<string, string> {
    if (!this.cfg.flagsmithApiKey) {
      throw new Error('FLAGSMITH_API_KEY is not configured in .env');
    }
    return {
      Authorization: `Api-Key ${this.cfg.flagsmithApiKey}`,
      'Content-Type': 'application/json',
    };
  }

  private requireDevKey(): string {
    if (!this.cfg.devEnvironmentKey) {
      throw new Error('FLAGSMITH_DEV_ENVIRONMENT_KEY is not configured in .env');
    }
    return this.cfg.devEnvironmentKey;
  }

  private requireProjectId(): string {
    if (!this.cfg.projectId) {
      throw new Error('FLAGSMITH_PROJECT_ID is not configured in .env');
    }
    return this.cfg.projectId;
  }

  async checkHealth(): Promise<{ ok: boolean; status: number }> {
    try {
      const res = await fetch(`${this.cfg.flagsmithBaseUrl}/health`);
      return { ok: res.ok, status: res.status };
    } catch {
      return { ok: false, status: 0 };
    }
  }

  async request<T>(path: string, init: RequestInit = {}): Promise<T> {
    const cleanPath = path.replace(/^\/+/, '');
    const res = await fetch(`${this.cfg.flagsmithApiUrl}${cleanPath}`, {
      ...init,
      headers: {
        ...this.adminHeaders,
        ...(init.headers || {}),
      },
    });
    const text = await res.text();
    if (!res.ok) {
      throw new Error(redactSecrets(`Flagsmith API ${res.status} on ${cleanPath}: ${text}`, this.cfg));
    }
    return (text ? JSON.parse(text) : {}) as T;
  }

  async runCli(args: string[], options: { environment?: 'Development' } = {}): Promise<string> {
    if (!this.cfg.flagsmithApiKey) {
      throw new Error('FLAGSMITH_API_KEY is not configured in .env');
    }
    const devKey = this.requireDevKey();
    const projectId = this.requireProjectId();
    const hostVar = getHostScopedApiKeyVar(this.cfg.flagsmithBaseUrl);

    const cliArgs = [
      '--api-url',
      this.cfg.flagsmithBaseUrl,
      '--project',
      projectId,
      ...(options.environment === 'Development' ? ['--environment', devKey] : []),
      ...args,
    ];

    try {
      const { stdout } = await execFileAsync(this.cfg.cliBinaryPath, cliArgs, {
        env: {
          ...process.env,
          [hostVar]: this.cfg.flagsmithApiKey,
        },
        timeout: 15000,
      });
      return redactSecrets(stdout, this.cfg);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(`Flagsmith CLI failed: ${msg}`, this.cfg));
    }
  }

  /**
   * Strictly read-only CLI flag list for Production inspection (never accepts mutation args).
   */
  async listProdFlagsReadOnlyViaCli(): Promise<CliFlagSummary[]> {
    if (!this.cfg.flagsmithApiKey) {
      throw new Error('FLAGSMITH_API_KEY is not configured in .env');
    }
    const prodKey = this.cfg.prodEnvironmentKey?.trim();
    if (!prodKey) {
      throw new Error('FLAGSMITH_PROD_ENVIRONMENT_KEY is not configured in .env');
    }
    const projectId = this.requireProjectId();
    const hostVar = getHostScopedApiKeyVar(this.cfg.flagsmithBaseUrl);

    try {
      const { stdout } = await execFileAsync(
        this.cfg.cliBinaryPath,
        [
          '--api-url',
          this.cfg.flagsmithBaseUrl,
          '--project',
          projectId,
          '--environment',
          prodKey,
          '--json',
          'flag',
          'list',
        ],
        {
          env: {
            ...process.env,
            [hostVar]: this.cfg.flagsmithApiKey,
          },
          timeout: 15000,
        },
      );
      return JSON.parse(redactSecrets(stdout, this.cfg)) as CliFlagSummary[];
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new Error(redactSecrets(`Flagsmith Production read-only CLI list failed: ${msg}`, this.cfg));
    }
  }

  async listEnvironments(): Promise<SafeEnvironmentSummary[]> {
    const projectId = this.requireProjectId();
    const data = await this.request<{ results?: Array<{ id: number; name: string; api_key: string }> } | Array<{ id: number; name: string; api_key: string }>>(
      `environments/?project=${projectId}`,
    );
    const list = Array.isArray(data) ? data : data.results ?? [];
    return list.map((env) => ({
      id: env.id,
      name: env.name,
      hasKey: Boolean(env.api_key),
      isProductionLocked: env.name.toLowerCase().includes('prod'),
    }));
  }

  async listDevFlagsViaCli(): Promise<CliFlagSummary[]> {
    const raw = await this.runCli(['--json', 'flag', 'list'], { environment: 'Development' });
    return JSON.parse(raw) as CliFlagSummary[];
  }

  async getDevFlagViaCli(featureName: string): Promise<CliFlagSummary> {
    const raw = await this.runCli(['--json', 'flag', 'get', featureName], {
      environment: 'Development',
    });
    return JSON.parse(raw) as CliFlagSummary;
  }

  async listDevWarehouseConnections(): Promise<Array<Record<string, unknown>>> {
    const devKey = this.requireDevKey();
    const data = await this.request<Array<Record<string, unknown>> | { results?: Array<Record<string, unknown>> }>(
      `environments/${devKey}/warehouse-connections/`,
    );
    return Array.isArray(data) ? data : data.results ?? [];
  }

  async listDevExperiments(): Promise<ExperimentSummary[]> {
    const devKey = this.requireDevKey();
    const data = await this.request<{ results?: ExperimentSummary[] } | ExperimentSummary[]>(
      `environments/${devKey}/experiments/`,
    );
    return Array.isArray(data) ? data : data.results ?? [];
  }

  async getDevExperiment(experimentId: number): Promise<ExperimentSummary> {
    const devKey = this.requireDevKey();
    return await this.request<ExperimentSummary>(`environments/${devKey}/experiments/${experimentId}/`);
  }

  async getDevExperimentResults(experimentId: number): Promise<ExperimentResultsPayload | null> {
    const devKey = this.requireDevKey();
    const data = await this.request<{ results: ExperimentResultsPayload | null }>(
      `environments/${devKey}/experiments/${experimentId}/results/`,
    );
    return data.results ?? null;
  }

  async refreshDevExperiment(experimentId: number): Promise<void> {
    const devKey = this.requireDevKey();
    assertDevelopmentOnly('Development', this.cfg);
    await this.request(`environments/${devKey}/experiments/${experimentId}/exposures/refresh/`, {
      method: 'POST',
    });
    await this.request(`environments/${devKey}/experiments/${experimentId}/results/refresh/`, {
      method: 'POST',
    });
  }

  async listAuditLogs(limit = 20): Promise<AuditLogSummary[]> {
    const projectId = this.requireProjectId();
    const data = await this.request<{ results?: AuditLogSummary[] }>(
      `projects/${projectId}/audit/?page_size=${limit}`,
    );
    return data.results ?? [];
  }

  /**
   * Ensures a clean running experiment exists for `checkout_experience` in Development.
   * Completes any pre-existing unkeyed smoke experiment if requested so metrics start clean.
   */
  async ensureCleanCheckoutExperiment(options: { forceFresh?: boolean } = {}): Promise<{
    experiment: ExperimentSummary;
    featureId: number;
    variantOptionId: number;
  }> {
    assertDevelopmentOnly('Development', this.cfg);
    const devKey = this.requireDevKey();
    const projectId = this.requireProjectId();

    // 1. Find checkout_experience feature + express_one_click variant option
    const featuresRes = await this.request<{
      results?: Array<{
        id: number;
        name: string;
        multivariate_options?: Array<{ id: number; key: string | null; string_value: string | null }>;
      }>;
    }>(`projects/${projectId}/features/`);
    const feature = (featuresRes.results ?? []).find((f) => f.name === 'checkout_experience');
    if (!feature) {
      throw new Error('Feature "checkout_experience" not found in Flagsmith project.');
    }
    const expressOption = (feature.multivariate_options ?? []).find(
      (o) => o.key === 'express_one_click' || o.string_value === 'express_one_click',
    );
    if (!expressOption) {
      throw new Error('Multivariate option "express_one_click" not found on checkout_experience.');
    }

    // 2. Ensure metric checkout_completed exists
    const metricsRes = await this.request<{ results?: Array<{ id: number; name: string }> } | Array<{ id: number; name: string }>>(
      `environments/${devKey}/experiment-metrics/`,
    );
    const metrics = Array.isArray(metricsRes) ? metricsRes : metricsRes.results ?? [];
    let metric = metrics.find((m) => m.name === 'checkout_completed');
    if (!metric) {
      metric = await this.request<{ id: number; name: string }>(`environments/${devKey}/experiment-metrics/`, {
        method: 'POST',
        body: JSON.stringify({
          name: 'checkout_completed',
          description: 'User completed FlagMart checkout flow',
          aggregation: 'occurrence',
          direction: 'up',
          definition: { version: 1, event: 'checkout_completed' },
        }),
      });
    }

    // 3. Find active (non-completed) experiment or start a clean one
    const experiments = await this.listDevExperiments();
    const active = experiments.filter((e) => extractExperimentFeatureId(e) === feature.id && e.status !== 'completed');
    let running = active.find((e) => e.status === 'running');

    if (options.forceFresh) {
      for (const exp of active) {
        if (exp.status === 'created') {
          await this.request(`environments/${devKey}/experiments/${exp.id}/`, {
            method: 'DELETE',
          });
        } else {
          await this.request(`environments/${devKey}/experiments/${exp.id}/complete/`, {
            method: 'POST',
            body: JSON.stringify({ rollout_decision: 'control' }),
          });
        }
      }
      running = undefined;
    } else if (!running && active.length > 0) {
      const firstActive = active[0];
      if (firstActive.status === 'created') {
        running = await this.request<ExperimentSummary>(
          `environments/${devKey}/experiments/${firstActive.id}/start/`,
          { method: 'POST' },
        );
      } else {
        running = firstActive;
      }
    }

    if (!running) {
      const created = await this.request<ExperimentSummary>(`environments/${devKey}/experiments/`, {
        method: 'POST',
        body: JSON.stringify({
          feature: feature.id,
          name: `FlagMart Checkout Experiment #${experiments.length + 1}`,
          hypothesis: 'express_one_click reduces checkout friction and lifts checkout_completed conversion over control',
          metrics: [{ metric: metric.id, expected_direction: 'increase' }],
          experiment_rollout: {
            enabled: true,
            rollout_percentage: 100,
            feature_state_value: { type: 'string', value: 'control' },
            multivariate_feature_state_values: [
              { multivariate_feature_option: expressOption.id, percentage_allocation: 50 },
            ],
          },
        }),
      });
      running = await this.request<ExperimentSummary>(
        `environments/${devKey}/experiments/${created.id}/start/`,
        { method: 'POST' },
      );
    }

    return {
      experiment: running,
      featureId: feature.id,
      variantOptionId: expressOption.id,
    };
  }
}
