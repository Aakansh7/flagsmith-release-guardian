#!/usr/bin/env node
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rawApiUrl = (process.env.FLAGSMITH_API_URL || 'http://localhost:8000/api/v1/').trim();
const baseUrl = rawApiUrl.replace(/\/api\/v1\/?$/, '');

const localCli = process.env.USERPROFILE
  ? path.join(process.env.USERPROFILE, '.local', 'bin', 'flagsmith.exe')
  : 'flagsmith';
const cliBin = fs.existsSync(localCli) ? localCli : 'flagsmith';

async function main() {
  const cliVersion = execFileSync(cliBin, ['--version'], { encoding: 'utf8' }).trim();
  const healthRes = await fetch(`${baseUrl}/health`);

  console.log(
    JSON.stringify(
      {
        ok: healthRes.ok,
        cliVersion,
        flagsmithBaseUrl: baseUrl,
        healthStatus: healthRes.status,
        hasOrgApiKey: Boolean(process.env.FLAGSMITH_API_KEY),
        hasDevEnvironmentKey: Boolean(process.env.FLAGSMITH_DEV_ENVIRONMENT_KEY),
        hasProdEnvironmentKey: Boolean(process.env.FLAGSMITH_PROD_ENVIRONMENT_KEY),
        projectId: process.env.FLAGSMITH_PROJECT_ID || null,
        productionLocked: true,
        allowedMutationEnvironment: 'Development',
      },
      null,
      2,
    ),
  );

  if (!healthRes.ok) process.exit(1);
}

main().catch((err) => {
  console.error('PREFLIGHT_FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
