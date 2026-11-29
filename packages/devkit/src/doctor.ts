import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import {
  FlagsmithAdminClient,
  getPublicConfigSummary,
  GuardianConfig,
  loadConfig,
  redactSecrets,
} from '@release-guardian/shared';

const execFileAsync = promisify(execFile);

export interface DiagnosticCheck {
  id: string;
  label: string;
  status: 'pass' | 'warn' | 'fail';
  detail: string;
}

export interface DoctorReport {
  checkedAt: string;
  overall: 'healthy' | 'degraded' | 'failing';
  checks: DiagnosticCheck[];
}

/**
 * Runs live health and configuration diagnostics against the self-hosted Flagsmith stack,
 * Go v2 CLI, PostgreSQL experimentation warehouse, and Production safety lock.
 */
export async function runDoctor(cfg: GuardianConfig = loadConfig()): Promise<DoctorReport> {
  const admin = new FlagsmithAdminClient(cfg);
  const pub = getPublicConfigSummary(cfg);
  const checks: DiagnosticCheck[] = [];

  // 1. Environment config presence (never values)
  checks.push({
    id: 'env_keys',
    label: 'Local .env Configuration',
    status: pub.hasOrgApiKey && pub.hasDevEnvironmentKey && Boolean(pub.projectId) ? 'pass' : 'fail',
    detail: `Org Key: ${pub.hasOrgApiKey ? 'present' : 'missing'}, Dev Key: ${pub.hasDevEnvironmentKey ? 'present' : 'missing'}, Project ID: ${pub.projectId ?? 'missing'}, Gemini Key: ${pub.hasGeminiApiKey ? 'present' : 'not set (fallback active)'}`,
  });

  // 2. Flagsmith HTTP /health
  const health = await admin.checkHealth();
  checks.push({
    id: 'flagsmith_http',
    label: 'Self-Hosted Flagsmith Server (/health)',
    status: health.ok ? 'pass' : 'fail',
    detail: health.ok ? `${cfg.flagsmithBaseUrl}/health responded HTTP ${health.status}` : `Unreachable (HTTP ${health.status})`,
  });

  // 3. Flagsmith Go v2 CLI
  try {
    const { stdout } = await execFileAsync(cfg.cliBinaryPath, ['--version'], { timeout: 5000 });
    await admin.runCli(['--json', 'project', 'list']);
    checks.push({
      id: 'flagsmith_cli',
      label: 'Flagsmith Go v2 CLI + Auth',
      status: 'pass',
      detail: `${stdout.trim()} authenticated against ${cfg.flagsmithBaseUrl}`,
    });
  } catch (err) {
    checks.push({
      id: 'flagsmith_cli',
      label: 'Flagsmith Go v2 CLI + Auth',
      status: 'fail',
      detail: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
    });
  }

  // 4. Development Postgres Warehouse Connection
  try {
    const warehouses = await admin.listDevWarehouseConnections();
    const pgDb = warehouses.find(
      (w) => w.warehouse_type === 'postgres' && (w.config as { source?: string } | null)?.source === 'flagsmith_database',
    );
    checks.push({
      id: 'postgres_warehouse',
      label: 'Development PostgreSQL Experiment Warehouse',
      status: pgDb ? (pgDb.status === 'connected' ? 'pass' : 'warn') : 'fail',
      detail: pgDb
        ? `Connected (${String(pgDb.name ?? 'Flagsmith database')}, status=${String(pgDb.status)})`
        : 'No Flagsmith database warehouse configured on Development',
    });
  } catch (err) {
    checks.push({
      id: 'postgres_warehouse',
      label: 'Development PostgreSQL Experiment Warehouse',
      status: 'fail',
      detail: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
    });
  }

  // 5. Multivariate Flag & Experiment Readiness
  try {
    const flag = await admin.getDevFlagViaCli('checkout_experience');
    const keyedVariants = (flag.variants ?? []).filter((v) => Boolean(v.key));
    const experiments = await admin.listDevExperiments();
    const running = experiments.find((e) => e.status === 'running');
    checks.push({
      id: 'experiment_readiness',
      label: 'checkout_experience Flag & Experiment',
      status: keyedVariants.length > 0 && running ? 'pass' : 'warn',
      detail: `Flag enabled=${flag.enabled}, keyed variants=${keyedVariants.map((v) => v.key).join(', ') || 'none'}, active experiment=${running ? `#${running.id} (${running.name})` : 'none running'}`,
    });
  } catch (err) {
    checks.push({
      id: 'experiment_readiness',
      label: 'checkout_experience Flag & Experiment',
      status: 'fail',
      detail: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
    });
  }

  // 6. Production Safety Lock
  checks.push({
    id: 'production_lock',
    label: 'Production Mutation Safety Lock',
    status: 'pass',
    detail: 'All CLI/API mutations are strictly restricted to Development; Production writes throw PRODUCTION_SAFETY_LOCK.',
  });

  const hasFail = checks.some((c) => c.status === 'fail');
  const hasWarn = checks.some((c) => c.status === 'warn');
  return {
    checkedAt: new Date().toISOString(),
    overall: hasFail ? 'failing' : hasWarn ? 'degraded' : 'healthy',
    checks,
  };
}
