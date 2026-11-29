import 'dotenv/config';
import fs from 'node:fs';
import path from 'node:path';

export interface GuardianConfig {
  flagsmithApiUrl: string;
  flagsmithBaseUrl: string;
  eventsApiUrl: string;
  flagsmithApiKey: string | null;
  devEnvironmentKey: string | null;
  prodEnvironmentKey: string | null;
  projectId: string | null;
  geminiApiKey: string | null;
  consolePort: number;
  webhookPort: number;
  cliBinaryPath: string;
}

export interface SanitizedConfigSummary {
  flagsmithApiUrl: string;
  hasOrgApiKey: boolean;
  hasDevEnvironmentKey: boolean;
  hasProdEnvironmentKey: boolean;
  projectId: string | null;
  hasGeminiApiKey: boolean;
  productionLocked: true;
  allowedMutationEnvironment: 'Development';
}

function normalizeApiUrl(raw: string | undefined): string {
  const value = (raw || 'http://localhost:8000/api/v1/').trim();
  return value.endsWith('/') ? value : `${value}/`;
}

function resolveCliBinary(): string {
  const localAppBin = process.env.USERPROFILE
    ? path.join(process.env.USERPROFILE, '.local', 'bin', 'flagsmith.exe')
    : '';
  if (localAppBin && fs.existsSync(localAppBin)) {
    return localAppBin;
  }
  return 'flagsmith';
}

function cleanOptionalKey(val: string | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.startsWith('your_')) return null;
  return trimmed;
}

/**
 * Loads configuration from `.env` without exposing secret values to callers unless explicitly requested.
 */
export function loadConfig(): GuardianConfig {
  const flagsmithApiUrl = normalizeApiUrl(process.env.FLAGSMITH_API_URL);
  const flagsmithBaseUrl = flagsmithApiUrl.replace(/\/api\/v1\/?$/, '');
  const eventsApiUrl = flagsmithApiUrl.replace(/\/v1\/?$/, '/');

  return {
    flagsmithApiUrl,
    flagsmithBaseUrl,
    eventsApiUrl,
    flagsmithApiKey: cleanOptionalKey(process.env.FLAGSMITH_API_KEY),
    devEnvironmentKey: cleanOptionalKey(process.env.FLAGSMITH_DEV_ENVIRONMENT_KEY),
    prodEnvironmentKey: cleanOptionalKey(process.env.FLAGSMITH_PROD_ENVIRONMENT_KEY),
    projectId: cleanOptionalKey(process.env.FLAGSMITH_PROJECT_ID),
    geminiApiKey: cleanOptionalKey(process.env.GEMINI_API_KEY),
    consolePort: Number(process.env.UNIFIED_CONSOLE_PORT || 3000),
    webhookPort: Number(process.env.DEVKIT_WEBHOOK_PORT || 3001),
    cliBinaryPath: resolveCliBinary(),
  };
}

/**
 * Returns a safe public configuration summary with zero secrets.
 */
export function getPublicConfigSummary(cfg: GuardianConfig = loadConfig()): SanitizedConfigSummary {
  return {
    flagsmithApiUrl: cfg.flagsmithApiUrl,
    hasOrgApiKey: Boolean(cfg.flagsmithApiKey),
    hasDevEnvironmentKey: Boolean(cfg.devEnvironmentKey),
    hasProdEnvironmentKey: Boolean(cfg.prodEnvironmentKey),
    projectId: cfg.projectId,
    hasGeminiApiKey: Boolean(cfg.geminiApiKey),
    productionLocked: true,
    allowedMutationEnvironment: 'Development',
  };
}

/**
 * Hard safety guard: blocks any write/mutation aimed outside the Development environment.
 */
export function assertDevelopmentOnly(
  targetEnvironment: string,
  cfg: GuardianConfig = loadConfig(),
): void {
  const normalized = targetEnvironment.trim().toLowerCase();
  if (normalized === 'production' || normalized === 'prod') {
    throw new Error('PRODUCTION_SAFETY_LOCK: Mutations to the Production environment are strictly prohibited.');
  }
  if (cfg.prodEnvironmentKey && targetEnvironment.trim() === cfg.prodEnvironmentKey) {
    throw new Error('PRODUCTION_SAFETY_LOCK: Production environment key cannot be used for mutations.');
  }
  if (
    normalized !== 'development' &&
    normalized !== 'dev' &&
    (!cfg.devEnvironmentKey || targetEnvironment.trim() !== cfg.devEnvironmentKey)
  ) {
    throw new Error(
      `ENVIRONMENT_SAFETY_LOCK: Only the Development environment is permitted for mutations (received "${targetEnvironment}").`,
    );
  }
}

/**
 * Masks any secret keys that might appear inside an arbitrary error string.
 */
export function redactSecrets(text: string, cfg: GuardianConfig = loadConfig()): string {
  let out = text;
  const secrets = [cfg.flagsmithApiKey, cfg.devEnvironmentKey, cfg.prodEnvironmentKey, cfg.geminiApiKey];
  for (const secret of secrets) {
    if (secret && secret.length > 4) {
      out = out.split(secret).join('[REDACTED]');
    }
  }
  return out;
}
