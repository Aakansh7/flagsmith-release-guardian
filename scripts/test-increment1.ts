import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { assertDevelopmentOnly } from '@release-guardian/shared';
import { createConsoleApp } from '../apps/console/src/server.js';

async function postJson<T>(url: string, body: unknown): Promise<T> {
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = (await res.json()) as { ok?: boolean; error?: string } & T;
  if (!res.ok || data.ok === false) {
    throw new Error(`POST ${url} failed (${res.status}): ${data.error ?? JSON.stringify(data)}`);
  }
  return data;
}

async function run() {
  // 1. Verify Production Safety Lock
  let prodBlocked = false;
  try {
    assertDevelopmentOnly('Production');
  } catch (e) {
    prodBlocked = String(e).includes('PRODUCTION_SAFETY_LOCK');
  }
  if (!prodBlocked) throw new Error('Production safety lock failed!');
  console.log('1. Production safety lock verified.');

  // 2. Start console server on ephemeral port
  const { app, experimentLab } = createConsoleApp();
  const server = await new Promise<Server>((resolve) => {
    const s = app.listen(0, () => resolve(s));
  });
  const addr = server.address() as AddressInfo;
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const statusRes = await fetch(`${base}/api/status`);
    const statusJson = await statusRes.json();
    console.log('2. /api/status:', statusRes.status, 'flagsmithHealth:', statusJson.flagsmithHealth, 'envs:', statusJson.environments);

    // 3. Start clean Experiment #2 in Development
    const readyJson = await postJson<{ experiment: unknown }>(`${base}/api/experiment-lab/ensure-ready`, {
      forceFresh: true,
    });
    console.log('3. Clean experiment ready:', readyJson.experiment);

    // 4. Real user checkout evaluation + conversion
    const evalJson = await postJson<{ evaluation: { variant: string } }>(`${base}/api/experiment-lab/evaluate`, {
      userId: 'alice_real_01',
    });
    console.log('4a. Real user eval:', evalJson.evaluation);

    const convJson = await postJson<{ state: { localMetrics: unknown } }>(`${base}/api/experiment-lab/convert`, {
      userId: 'alice_real_01',
      variant: evalJson.evaluation.variant,
      orderValue: 79,
    });
    console.log('4b. Real vs Sim after real checkout:', convJson.state.localMetrics);

    // 5. Simulated traffic (40 sessions) + live Flagsmith Bayesian results
    const simJson = await postJson<{
      result: unknown;
      state: { localMetrics: unknown; flagsmithResults: unknown };
    }>(`${base}/api/experiment-lab/simulate`, { count: 40 });
    console.log('5a. Simulation batch:', simJson.result);
    console.log('5b. Local metrics (realUser vs simulated):', simJson.state.localMetrics);
    console.log('5c. Flagsmith Bayesian results:', JSON.stringify(simJson.state.flagsmithResults, null, 2));

    // 6. Verify static UI serves cleanly
    const htmlRes = await fetch(`${base}/`);
    console.log('6. Console HTML status:', htmlRes.status, 'len:', (await htmlRes.text()).length);
  } finally {
    await experimentLab.close();
    await new Promise<void>((r) => server.close(() => r()));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
