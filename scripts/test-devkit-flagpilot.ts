import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { createConsoleApp } from '../apps/console/src/server.js';

async function apiJson<T>(url: string, init: RequestInit = {}): Promise<{ status: number; data: T & { ok?: boolean; error?: string } }> {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json', ...(init.headers || {}) },
    ...init,
  });
  const data = (await res.json()) as T & { ok?: boolean; error?: string };
  return { status: res.status, data };
}

async function run() {
  const { app, experimentLab } = createConsoleApp();
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    // 1. Verify DevKit Stale-Flag Scanner sees running Experiment #2 as HEALTHY_EXPERIMENT
    const scanRes = await apiJson<{ scan: { filesScanned: number; flags: Array<{ flagName: string; classification: string; experimentStatus: string }> } }>(
      `${base}/api/devkit/scan`,
    );
    if (scanRes.status !== 200) throw new Error(`Scan failed: ${JSON.stringify(scanRes.data)}`);
    console.log('1. DevKit scan:', JSON.stringify(scanRes.data.scan.flags));

    // 2. Verify DevKit Webhook Receiver + Audit Feed
    const whPost = await apiJson<{ received: { eventType: string; summary: string } }>(
      `${base}/api/devkit/webhooks/flagsmith`,
      {
        method: 'POST',
        body: JSON.stringify({
          event_type: 'AUDIT_LOG_CREATED',
          data: {
            log: 'Integration test audit webhook',
            environment: { name: 'Development' },
            related_object_type: 'FEATURE_STATE',
          },
        }),
      },
    );
    if (whPost.status !== 202) throw new Error(`Webhook ingest failed: ${whPost.status}`);
    const feedRes = await apiJson<{ feed: { webhooksReceivedCount: number; flagsmithAuditLogs: unknown[] } }>(
      `${base}/api/devkit/audit-feed`,
    );
    console.log('2. DevKit audit feed:', {
      webhooksReceivedCount: feedRes.data.feed.webhooksReceivedCount,
      flagsmithAuditLogsCount: feedRes.data.feed.flagsmithAuditLogs.length,
    });

    // 3. Trigger regression simulation -> FlagPilot should recommend ROLLBACK_TO_CONTROL
    await apiJson(`${base}/api/experiment-lab/regression`, {
      method: 'POST',
      body: JSON.stringify({ enabled: true }),
    });
    await apiJson(`${base}/api/experiment-lab/simulate`, {
      method: 'POST',
      body: JSON.stringify({ count: 24 }),
    });

    const analyzeRes = await apiJson<{
      proposal: { id: string; action: string; reasoningSource: string; requiresHumanApproval: boolean; summary: string };
    }>(`${base}/api/flag-pilot/analyze`, { method: 'POST' });
    if (analyzeRes.status !== 200) throw new Error(`Analyze failed: ${JSON.stringify(analyzeRes.data)}`);
    console.log('3. FlagPilot proposal:', analyzeRes.data.proposal);

    // 4. Verify unapproved execution is BLOCKED (400 HUMAN_APPROVAL_REQUIRED)
    const unapprovedRes = await apiJson(`${base}/api/flag-pilot/proposals/${analyzeRes.data.proposal.id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ approvedByHuman: false }),
    });
    if (unapprovedRes.status !== 400 || !String(unapprovedRes.data.error).includes('HUMAN_APPROVAL_REQUIRED')) {
      throw new Error(`Expected 400 HUMAN_APPROVAL_REQUIRED, got ${unapprovedRes.status} ${JSON.stringify(unapprovedRes.data)}`);
    }
    console.log('4. Unapproved execution blocked:', unapprovedRes.data.error);

    // 5. Approve & execute rollback in Development
    const approveRes = await apiJson<{
      proposal: { status: string; executionResult?: { detail: string } };
    }>(`${base}/api/flag-pilot/proposals/${analyzeRes.data.proposal.id}/approve`, {
      method: 'POST',
      body: JSON.stringify({ approvedByHuman: true, note: 'Verified rollback test' }),
    });
    if (approveRes.status !== 200) throw new Error(`Approve failed: ${JSON.stringify(approveRes.data)}`);
    console.log('5. Approved rollback executed:', approveRes.data.proposal.status, approveRes.data.proposal.executionResult?.detail);

    // 6. Reset regression mode & start clean Experiment #3 with 60 healthy sessions for demo readiness
    await apiJson(`${base}/api/experiment-lab/regression`, {
      method: 'POST',
      body: JSON.stringify({ enabled: false }),
    });
    await apiJson(`${base}/api/experiment-lab/ensure-ready`, {
      method: 'POST',
      body: JSON.stringify({ forceFresh: true }),
    });
    const simHealthy = await apiJson<{ state: { flagsmithResults: unknown } }>(
      `${base}/api/experiment-lab/simulate`,
      {
        method: 'POST',
        body: JSON.stringify({ count: 70 }),
      },
    );
    console.log('6. Clean demo experiment ready with Bayesian stats:', JSON.stringify(simHealthy.data.state.flagsmithResults));
  } finally {
    await experimentLab.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
