import express from 'express';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AuditWebhookSink,
  runDoctor,
  scanCodebaseFlags,
  WebhookAuthenticationError,
  WebhookValidationError,
} from '@release-guardian/devkit';
import { ExperimentLabService } from '@release-guardian/experiment-lab';
import { FlagPilotService } from '@release-guardian/flag-pilot';
import {
  FlagsmithAdminClient,
  getPublicConfigSummary,
  loadConfig,
  redactSecrets,
} from '@release-guardian/shared';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.resolve(__dirname, '../public');

export function createConsoleApp(
  customCfg?: ReturnType<typeof loadConfig>,
  options?: { webhookSecret?: string | null; experimentLab?: ExperimentLabService },
) {
  const cfg = customCfg ?? loadConfig();
  const admin = new FlagsmithAdminClient(cfg);
  const experimentLab = options?.experimentLab ?? new ExperimentLabService(cfg);
  const webhookSink = new AuditWebhookSink(
    cfg,
    options && 'webhookSecret' in options ? { webhookSecret: options.webhookSecret } : undefined,
  );
  const flagPilot = new FlagPilotService(cfg);

  const app = express();
  app.use(
    express.json({
      verify: (req, _res, buf) => {
        (req as express.Request & { rawBody?: string }).rawBody = buf.toString('utf8');
      },
    }),
  );
  app.use(express.static(publicDir));

  // Global status (never exposes API keys or secrets)
  app.get('/api/status', async (_req, res) => {
    try {
      const [health, envs] = await Promise.all([
        admin.checkHealth(),
        admin.listEnvironments().catch(() => []),
      ]);
      res.json({
        ok: true,
        config: getPublicConfigSummary(cfg),
        flagsmithHealth: health,
        environments: envs,
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  // Track 1: ExperimentLab routes (strictly Development environment)
  app.get('/api/experiment-lab/state', async (req, res) => {
    try {
      const refresh = req.query.refresh === 'true';
      const state = await experimentLab.getState(refresh);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/experiment-lab/ensure-ready', async (req, res) => {
    try {
      const forceFresh = Boolean(req.body?.forceFresh);
      const experiment = await experimentLab.ensureReady(forceFresh);
      const state = await experimentLab.getState(false);
      res.json({ ok: true, experiment, state });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/experiment-lab/evaluate', async (req, res) => {
    try {
      const userId = String(req.body?.userId || '').trim();
      if (!userId) {
        res.status(400).json({ ok: false, error: 'userId is required' });
        return;
      }
      const evaluation = await experimentLab.evaluateCheckout(userId, 'real_user');
      res.json({ ok: true, evaluation });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/experiment-lab/convert', async (req, res) => {
    try {
      const userId = String(req.body?.userId || '').trim();
      const variant = String(req.body?.variant || 'control').trim();
      const orderValue = Number(req.body?.orderValue ?? 69);
      if (!userId) {
        res.status(400).json({ ok: false, error: 'userId is required' });
        return;
      }
      await experimentLab.recordConversion({
        userId,
        variant,
        trafficSource: 'real_user',
        orderValue: Number.isFinite(orderValue) ? orderValue : 69,
        flushImmediately: true,
      });
      const state = await experimentLab.getState(false);
      res.json({ ok: true, state });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/experiment-lab/simulate', async (req, res) => {
    try {
      const count = Number(req.body?.count ?? 40);
      const result = await experimentLab.runTrafficSimulation(count);
      const state = await experimentLab.getState(false);
      res.json({ ok: true, result, state });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), cfg);
      const status = msg.includes('NO_RUNNING_EXPERIMENT') ? 409 : 500;
      res.status(status).json({
        ok: false,
        error: msg,
      });
    }
  });

  app.post('/api/experiment-lab/regression', async (req, res) => {
    try {
      const enabled = Boolean(req.body?.enabled);
      const result = experimentLab.setRegressionMode(enabled);
      const state = await experimentLab.getState(false);
      res.json({ ok: true, ...result, state });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/experiment-lab/refresh-results', async (_req, res) => {
    try {
      await experimentLab.refreshFlagsmithResults();
      const state = await experimentLab.getState(false);
      res.json({ ok: true, state });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), cfg);
      const status = msg.includes('NO_RUNNING_EXPERIMENT') ? 409 : 500;
      res.status(status).json({
        ok: false,
        error: msg,
      });
    }
  });

  // Track 3: DevKit routes (Health Doctor, Audit Webhook Sink, Stale-Flag Scanner)
  app.get('/api/devkit/doctor', async (_req, res) => {
    try {
      const report = await runDoctor(cfg);
      res.json({ ok: true, report });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.get('/api/devkit/scan', async (_req, res) => {
    try {
      const scan = await scanCodebaseFlags(process.cwd(), cfg);
      res.json({ ok: true, scan });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/devkit/webhooks/flagsmith', (req, res) => {
    try {
      const rawBody = (req as express.Request & { rawBody?: string }).rawBody;
      const signature = req.header('X-Flagsmith-Signature') ?? undefined;
      const entry = webhookSink.ingest(req.body, rawBody, signature);
      res.status(202).json({
        ok: true,
        authenticated: entry.authenticated,
        authMode: entry.authStatus,
        ...(entry.authenticated
          ? {}
          : {
              warning:
                'Webhook authentication is DISABLED (DEVKIT_WEBHOOK_SECRET not configured; local development mode only).',
            }),
        received: entry,
      });
    } catch (err) {
      const status =
        err instanceof WebhookAuthenticationError
          ? 401
          : err instanceof WebhookValidationError
            ? 400
            : 500;
      const secret = webhookSink.getConfiguredSecret();
      let msg = redactSecrets(err instanceof Error ? err.message : String(err), cfg);
      if (secret && secret.length > 4) {
        msg = msg.split(secret).join('[REDACTED]');
      }
      res.status(status).json({
        ok: false,
        error: msg,
      });
    }
  });

  app.get('/api/devkit/audit-feed', async (_req, res) => {
    try {
      const feed = await webhookSink.getCombinedAuditFeed(15);
      res.json({ ok: true, feed });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  // Track 2: FlagPilot AI Release Agent routes (Mandatory Human Approval Gate, Development only)
  app.get('/api/flag-pilot/proposals', (_req, res) => {
    res.json({ ok: true, proposals: flagPilot.listProposals() });
  });

  app.post('/api/flag-pilot/analyze', async (_req, res) => {
    try {
      const proposal = await flagPilot.createProposal(experimentLab);
      res.json({ ok: true, proposal, proposals: flagPilot.listProposals() });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  app.post('/api/flag-pilot/proposals/:id/approve', async (req, res) => {
    try {
      const approvedByHuman = req.body?.approvedByHuman === true;
      const note = typeof req.body?.note === 'string' ? req.body.note : undefined;
      const proposal = await flagPilot.approveAndExecute(req.params.id, {
        approvedByHuman,
        note,
      });
      webhookSink.recordInternalGovernanceEvent({
        event_type: 'AUDIT_LOG_CREATED',
        data: {
          log: `FlagPilot human-approved ${proposal.action} on ${proposal.featureName}: ${proposal.executionResult?.detail ?? ''}`,
          environment: { name: proposal.environment },
          related_object_type: 'FEATURE_STATE',
          changed_by: 'human_reviewer',
        },
      });
      res.json({ ok: true, proposal, proposals: flagPilot.listProposals() });
    } catch (err) {
      const msg = redactSecrets(err instanceof Error ? err.message : String(err), cfg);
      const code =
        msg.includes('HUMAN_APPROVAL_REQUIRED') ||
        msg.includes('INVALID_ROLLOUT_PAYLOAD') ||
        msg.includes('SAFETY_LOCK')
          ? 400
          : 500;
      res.status(code).json({ ok: false, error: msg });
    }
  });

  app.post('/api/flag-pilot/proposals/:id/reject', (req, res) => {
    try {
      const reason = typeof req.body?.reason === 'string' ? req.body.reason : undefined;
      const proposal = flagPilot.rejectProposal(req.params.id, reason);
      webhookSink.recordInternalGovernanceEvent({
        event_type: 'AUDIT_LOG_CREATED',
        data: {
          log: `FlagPilot proposal ${proposal.id} (${proposal.action}) rejected by human reviewer`,
          environment: { name: proposal.environment },
          related_object_type: 'EXPERIMENT',
          changed_by: 'human_reviewer',
        },
      });
      res.json({ ok: true, proposal, proposals: flagPilot.listProposals() });
    } catch (err) {
      res.status(400).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  // Track 4: Read-only Agent Skill metadata & file verification
  app.get('/api/skill/info', (_req, res) => {
    try {
      const skillDir = path.resolve(process.cwd(), 'skills/flagsmith-release-guardian');
      const skillMdPath = path.join(skillDir, 'SKILL.md');
      const raw = fs.existsSync(skillMdPath) ? fs.readFileSync(skillMdPath, 'utf8') : '';
      const fmMatch = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
      const frontmatter: Record<string, string> = {};
      if (fmMatch) {
        for (const line of fmMatch[1].split(/\r?\n/)) {
          const kv = line.match(/^\s*([a-zA-Z0-9_-]+):\s*(.+)$/);
          if (kv) {
            frontmatter[kv[1]] = kv[2].replace(/^["']|["']$/g, '').trim();
          }
        }
      }

      const expectedFiles = [
        { path: 'SKILL.md', role: 'Skill manifest, safety rules & 6-step release workflow' },
        { path: 'references/cli-cheatsheet.md', role: 'Token-efficient Flagsmith v2 CLI commands' },
        { path: 'references/safety-checklist.md', role: 'Immutable Production & 5-gate cleanup checklist' },
        { path: 'scripts/preflight.mjs', role: 'CLI, /health & .env pre-flight verification' },
        { path: 'scripts/scan-stale-flags.mjs', role: 'Codebase + Dev/Prod read-only flag scanner' },
      ];

      res.json({
        ok: true,
        skill: {
          name: frontmatter.name || 'flagsmith-release-guardian',
          version: frontmatter.version || '1.1.0',
          license: frontmatter.license || 'MIT',
          description: frontmatter.description || '',
          compatibility: frontmatter.compatibility || '',
          lineCount: raw ? raw.split(/\r?\n/).length : 0,
          files: expectedFiles.map((f) => ({
            ...f,
            exists: fs.existsSync(path.join(skillDir, f.path)),
          })),
        },
      });
    } catch (err) {
      res.status(500).json({
        ok: false,
        error: redactSecrets(err instanceof Error ? err.message : String(err), cfg),
      });
    }
  });

  return { app, cfg, experimentLab, webhookSink, flagPilot };
}

const isEntrypoint = process.argv[1] && path.resolve(process.argv[1]) === __filename;
if (isEntrypoint) {
  const { app, cfg, experimentLab } = createConsoleApp();
  const server = app.listen(cfg.consolePort, () => {
    console.log(`Flagsmith Release Guardian Console running at http://localhost:${cfg.consolePort}`);
    console.log(`Target Flagsmith: ${cfg.flagsmithBaseUrl} | Mutations locked to: Development`);
  });

  const shutdown = async () => {
    await experimentLab.close();
    server.close(() => process.exit(0));
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
