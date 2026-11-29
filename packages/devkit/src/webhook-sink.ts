import crypto from 'node:crypto';
import {
  AuditLogSummary,
  FlagsmithAdminClient,
  GuardianConfig,
  loadConfig,
  redactSecrets,
} from '@release-guardian/shared';

export type WebhookAuthStatus =
  | 'verified_hmac_sha256'
  | 'disabled_unauthenticated_dev'
  | 'internal_governance';

export interface ReceivedWebhookEvent {
  id: string;
  receivedAt: string;
  eventType: 'FLAG_UPDATED' | 'AUDIT_LOG_CREATED' | string;
  authenticated: boolean;
  authStatus: WebhookAuthStatus;
  signatureValid: boolean | null;
  summary: string;
  environment: string | null;
  actor: string | null;
  rawType: string | null;
}

export interface DevKitAuditFeed {
  webhooksReceivedCount: number;
  webhookAuth: {
    configured: boolean;
    mode: 'hmac_sha256_enforced' | 'disabled_dev_only';
    note: string;
  };
  webhooks: ReceivedWebhookEvent[];
  flagsmithAuditLogs: AuditLogSummary[];
  ssrfNote: string;
}

export class WebhookAuthenticationError extends Error {
  readonly statusCode = 401;
  constructor(message: string) {
    super(message);
    this.name = 'WebhookAuthenticationError';
  }
}

export class WebhookValidationError extends Error {
  readonly statusCode = 400;
  constructor(message: string) {
    super(message);
    this.name = 'WebhookValidationError';
  }
}

function cleanSecret(value: string | null | undefined): string | null {
  if (!value) return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.startsWith('your_')) return null;
  return trimmed;
}

function scrubWebhookSecret(text: string, secret: string | null): string {
  if (!secret || secret.length <= 4) return text;
  return text.split(secret).join('[REDACTED]');
}

/**
 * Receives and validates Flagsmith Webhook events (`FLAG_UPDATED`, `AUDIT_LOG_CREATED`)
 * using constant-time HMAC-SHA256 verification when `DEVKIT_WEBHOOK_SECRET` is configured,
 * and combines them with live Flagsmith Management Audit Logs.
 */
export class AuditWebhookSink {
  private readonly events: ReceivedWebhookEvent[] = [];
  private readonly cfg: GuardianConfig;
  private readonly admin: FlagsmithAdminClient;
  private readonly explicitSecret: string | null | undefined;

  constructor(cfg: GuardianConfig = loadConfig(), options?: { webhookSecret?: string | null }) {
    this.cfg = cfg;
    this.admin = new FlagsmithAdminClient(cfg);
    this.explicitSecret =
      options && 'webhookSecret' in options ? cleanSecret(options.webhookSecret) : undefined;
  }

  getConfiguredSecret(): string | null {
    return this.explicitSecret !== undefined
      ? this.explicitSecret
      : cleanSecret(process.env.DEVKIT_WEBHOOK_SECRET);
  }

  isAuthConfigured(): boolean {
    return Boolean(this.getConfiguredSecret());
  }

  private verifySignature(
    secret: string,
    rawBodyText: string | undefined,
    signatureHeader: string | undefined,
  ): void {
    if (!signatureHeader || !signatureHeader.trim()) {
      throw new WebhookAuthenticationError(
        'WEBHOOK_AUTH_FAILED: Missing X-Flagsmith-Signature header.',
      );
    }
    if (typeof rawBodyText !== 'string') {
      throw new WebhookAuthenticationError(
        'WEBHOOK_AUTH_FAILED: Raw request body unavailable for HMAC verification.',
      );
    }

    const rawHeader = signatureHeader.trim();
    const normalizedHex = rawHeader.replace(/^sha256=/i, '').trim();
    if (!/^[0-9a-f]{64}$/i.test(normalizedHex)) {
      throw new WebhookAuthenticationError(
        'WEBHOOK_AUTH_FAILED: Malformed X-Flagsmith-Signature header (expected 64-char SHA-256 hex digest).',
      );
    }

    const expectedDigest = crypto.createHmac('sha256', secret).update(rawBodyText, 'utf8').digest();
    const providedDigest = Buffer.from(normalizedHex, 'hex');

    if (
      providedDigest.length !== expectedDigest.length ||
      !crypto.timingSafeEqual(providedDigest, expectedDigest)
    ) {
      throw new WebhookAuthenticationError(
        'WEBHOOK_AUTH_FAILED: Invalid X-Flagsmith-Signature.',
      );
    }
  }

  private validateAndParsePayload(payload: unknown): {
    eventType: string;
    data: Record<string, unknown>;
  } {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      throw new WebhookValidationError(
        'INVALID_WEBHOOK_PAYLOAD: Webhook body must be a JSON object.',
      );
    }
    const obj = payload as Record<string, unknown>;
    if (typeof obj.event_type !== 'string' || !obj.event_type.trim()) {
      throw new WebhookValidationError(
        'INVALID_WEBHOOK_PAYLOAD: "event_type" must be a non-empty string.',
      );
    }
    if (!obj.data || typeof obj.data !== 'object' || Array.isArray(obj.data)) {
      throw new WebhookValidationError(
        'INVALID_WEBHOOK_PAYLOAD: "data" must be a JSON object.',
      );
    }
    return {
      eventType: obj.event_type.trim(),
      data: obj.data as Record<string, unknown>,
    };
  }

  private buildAndStoreEntry(
    eventType: string,
    data: Record<string, unknown>,
    authStatus: WebhookAuthStatus,
    signatureValid: boolean | null,
    secret: string | null,
  ): ReceivedWebhookEvent {
    const newState = (data.new_state && typeof data.new_state === 'object' ? data.new_state : null) as Record<string, unknown> | null;
    const featureObj = (newState?.feature && typeof newState.feature === 'object' ? newState.feature : null) as Record<string, unknown> | null;
    const authorObj = (data.author && typeof data.author === 'object' ? data.author : null) as Record<string, unknown> | null;
    const envObj = (data.environment && typeof data.environment === 'object' ? data.environment : null) as Record<string, unknown> | null;

    let summary = 'Webhook payload received';
    if (typeof data.log === 'string' && data.log.trim()) {
      summary = data.log.trim();
    } else if (featureObj?.name) {
      summary = `Flag "${String(featureObj.name)}" updated (enabled=${String(newState?.enabled)}, value=${String(newState?.feature_state_value)})`;
    } else if (typeof data.changed_by === 'string' && data.changed_by.trim()) {
      summary = `${eventType} by ${data.changed_by.trim()}`;
    }

    const sanitizedSummary = scrubWebhookSecret(redactSecrets(summary, this.cfg), secret);
    const entry: ReceivedWebhookEvent = {
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      receivedAt: new Date().toISOString(),
      eventType,
      authenticated: authStatus === 'verified_hmac_sha256',
      authStatus,
      signatureValid,
      summary: sanitizedSummary,
      environment: typeof envObj?.name === 'string' ? envObj.name : typeof data.environment === 'string' ? data.environment : null,
      actor: typeof authorObj?.email === 'string' ? authorObj.email : typeof data.changed_by === 'string' ? data.changed_by : null,
      rawType: typeof data.related_object_type === 'string' ? data.related_object_type : null,
    };

    this.events.unshift(entry);
    if (this.events.length > 50) {
      this.events.length = 50;
    }
    return entry;
  }

  /**
   * Validates and stores an external HTTP webhook request.
   * Rejects missing/malformed/invalid signatures when `DEVKIT_WEBHOOK_SECRET` is configured.
   */
  ingest(payload: unknown, rawBodyText?: string, signatureHeader?: string): ReceivedWebhookEvent {
    const secret = this.getConfiguredSecret();
    let authStatus: WebhookAuthStatus = 'disabled_unauthenticated_dev';
    let signatureValid: boolean | null = null;

    if (secret) {
      this.verifySignature(secret, rawBodyText, signatureHeader);
      authStatus = 'verified_hmac_sha256';
      signatureValid = true;
    }

    const { eventType, data } = this.validateAndParsePayload(payload);
    return this.buildAndStoreEntry(eventType, data, authStatus, signatureValid, secret);
  }

  /**
   * Records an in-process FlagPilot governance decision (not an external webhook).
   */
  recordInternalGovernanceEvent(payload: unknown): ReceivedWebhookEvent {
    const { eventType, data } = this.validateAndParsePayload(payload);
    return this.buildAndStoreEntry(
      eventType,
      data,
      'internal_governance',
      null,
      this.getConfiguredSecret(),
    );
  }

  getReceivedWebhooks(): ReceivedWebhookEvent[] {
    return [...this.events];
  }

  async getCombinedAuditFeed(limit = 15): Promise<DevKitAuditFeed> {
    const flagsmithAuditLogs = await this.admin.listAuditLogs(limit).catch(() => []);
    const configured = this.isAuthConfigured();
    const webhookAuth = configured
      ? {
          configured: true,
          mode: 'hmac_sha256_enforced' as const,
          note: 'Webhook HMAC-SHA256 authentication is active (DEVKIT_WEBHOOK_SECRET configured).',
        }
      : {
          configured: false,
          mode: 'disabled_dev_only' as const,
          note: 'Webhook authentication is DISABLED (DEVKIT_WEBHOOK_SECRET is not set; local development mode only).',
        };

    return {
      webhooksReceivedCount: this.events.length,
      webhookAuth,
      webhooks: this.getReceivedWebhooks(),
      flagsmithAuditLogs,
      ssrfNote:
        `Self-hosted Flagsmith OSS sets audit_log_visibility_days=0 on the Audit REST endpoint and blocks localhost webhook URLs via NoSSRFURLField. DevKit receives Flagsmith webhooks at POST /api/devkit/webhooks/flagsmith and records FlagPilot governance decisions live. ${webhookAuth.note}`,
    };
  }
}
