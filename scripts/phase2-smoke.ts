import 'dotenv/config';
import { Flag, Flagsmith } from '@flagsmith/nodejs';

function requireEnv(name: string): string {
  const val = process.env[name];
  if (!val) {
    throw new Error(`Missing required environment variable: ${name}`);
  }
  return val;
}

async function main() {
  const rawApiUrl = process.env.FLAGSMITH_API_URL || 'http://localhost:8000/api/v1/';
  const apiUrl = rawApiUrl.replace(/\/?$/, '/');
  const eventsApiUrl = apiUrl.replace(/\/v1\/?$/, '/'); // EventProcessor appends 'v1/events'
  const apiKey = requireEnv('FLAGSMITH_API_KEY');
  const devEnvKey = requireEnv('FLAGSMITH_DEV_ENVIRONMENT_KEY');

  const adminHeaders = {
    Authorization: `Api-Key ${apiKey}`,
    'Content-Type': 'application/json',
  };

  // 0. Ensure Development warehouse uses Postgres Flagsmith database mode
  const whListRes = await fetch(`${apiUrl}environments/${devEnvKey}/warehouse-connections/`, { headers: adminHeaders });
  if (!whListRes.ok) throw new Error(`Failed to list warehouses: ${whListRes.status}`);
  const whListJson = await whListRes.json();
  const whList = Array.isArray(whListJson) ? whListJson : whListJson.results ?? [];
  const hasFlagsmithDb = whList.some(
    (w: { warehouse_type?: string; config?: { source?: string } | null }) =>
      w.warehouse_type === 'postgres' && w.config?.source === 'flagsmith_database'
  );
  if (!hasFlagsmithDb) {
    for (const oldWh of whList) {
      await fetch(`${apiUrl}environments/${devEnvKey}/warehouse-connections/${oldWh.id}/`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
    }
    const whCreateRes = await fetch(`${apiUrl}environments/${devEnvKey}/warehouse-connections/`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        warehouse_type: 'postgres',
        config: { source: 'flagsmith_database' },
      }),
    });
    const whCreateTxt = await whCreateRes.text();
    if (!whCreateRes.ok) {
      throw new Error(`Warehouse create failed (${whCreateRes.status}): ${whCreateTxt}`);
    }
    const createdWh = JSON.parse(whCreateTxt);
    console.log('Configured Flagsmith DB warehouse:', {
      id: createdWh.id,
      warehouse_type: createdWh.warehouse_type,
      status: createdWh.status,
      config: createdWh.config,
    });
  }

  // 1. Ensure metric exists
  const metricsRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiment-metrics/`, { headers: adminHeaders });
  if (!metricsRes.ok) throw new Error(`Failed to list metrics: ${metricsRes.status}`);
  const metricsJson = (await metricsRes.json()) as { results?: Array<{ id: number; name: string }> } | Array<{ id: number; name: string }>;
  const metrics = Array.isArray(metricsJson) ? metricsJson : metricsJson.results ?? [];
  const metric = metrics.find((m) => m.name === 'checkout_completed');
  if (!metric) throw new Error('Metric checkout_completed not found');

  // 2. Ensure a clean RUNNING experiment exists with keyed 50/50 split (50% control baseline, 50% express_one_click)
  const expListRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/`, { headers: adminHeaders });
  if (!expListRes.ok) throw new Error(`Failed to list experiments: ${expListRes.status}`);
  const expListJson = (await expListRes.json()) as { results?: Array<{ id: number; name: string; status: string }> } | Array<{ id: number; name: string; status: string }>;
  const experiments = Array.isArray(expListJson) ? expListJson : expListJson.results ?? [];
  for (const oldExp of experiments) {
    if (oldExp.status === 'created') {
      await fetch(`${apiUrl}environments/${devEnvKey}/experiments/${oldExp.id}/`, {
        method: 'DELETE',
        headers: adminHeaders,
      });
    }
  }

  let experiment = experiments.find((e) => e.status === 'running');

  if (!experiment) {
    const createExpRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/`, {
      method: 'POST',
      headers: adminHeaders,
      body: JSON.stringify({
        feature: 1,
        name: 'FlagMart Express Checkout Test',
        hypothesis: 'express_one_click checkout increases checkout_completed conversion over control',
        metrics: [{ metric: metric.id, expected_direction: 'increase' }],
        experiment_rollout: {
          enabled: true,
          rollout_percentage: 100,
          feature_state_value: { type: 'string', value: 'control' },
          multivariate_feature_state_values: [
            { multivariate_feature_option: 2, percentage_allocation: 50 },
          ],
        },
      }),
    });
    const expText = await createExpRes.text();
    if (!createExpRes.ok) {
      throw new Error(`Create experiment failed (${createExpRes.status}): ${expText}`);
    }
    experiment = JSON.parse(expText);
  }

  if (experiment!.status === 'created') {
    const startRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/${experiment!.id}/start/`, {
      method: 'POST',
      headers: adminHeaders,
    });
    const startText = await startRes.text();
    if (!startRes.ok) {
      throw new Error(`Start experiment failed (${startRes.status}): ${startText}`);
    }
    experiment = JSON.parse(startText);
  }

  console.log('Experiment active:', { id: experiment!.id, name: experiment!.name, status: experiment!.status });

  // 3. Initialize @flagsmith/nodejs SDK with self-hosted apiUrl & eventsApiUrl
  const client = new Flagsmith({
    environmentKey: devEnvKey,
    apiUrl,
    enableEvents: true,
    eventProcessorConfig: {
      eventsApiUrl,
      flushInterval: 0, // explicit flush at end of smoke test
      maxBuffer: 500,
    },
  });

  const variantCounts: Record<string, { exposures: number; conversions: number }> = {
    control: { exposures: 0, conversions: 0 },
    express_one_click: { exposures: 0, conversions: 0 },
  };

  const totalUsers = 120;
  for (let i = 1; i <= totalUsers; i++) {
    const userId = `smoke_v2_user_${i}`;
    const flag = await client.getExperimentFlag('checkout_experience', userId);
    const realFlag = flag instanceof Flag ? flag : null;
    const variant = String(realFlag?.variant ?? flag.value ?? 'control');
    if (i === 1) {
      console.log('Sample Flag object:', {
        enabled: flag.enabled,
        value: flag.value,
        variant: realFlag?.variant ?? null,
        reason: realFlag?.reason ?? null,
        experiment: realFlag?.experiment ?? null,
      });
    }
    if (!realFlag?.variant) {
      throw new Error(`Expected non-null flag.variant for ${userId}, got ${String(realFlag?.variant)}`);
    }
    if (!variantCounts[variant]) {
      variantCounts[variant] = { exposures: 0, conversions: 0 };
    }
    variantCounts[variant].exposures += 1;

    // Deterministic conversion rates: control ~20%, express_one_click ~50%
    const converted = variant === 'express_one_click' ? i % 2 === 0 : i % 5 === 0;
    if (converted) {
      client.trackEvent('checkout_completed', {
        identifier: userId,
        value: variant === 'express_one_click' ? 79.0 : 65.0,
      });
      variantCounts[variant].conversions += 1;
    }
  }

  console.log('SDK evaluation + conversion counts:', variantCounts);
  await client.flushEvents();
  await client.close();
  console.log('SDK events flushed cleanly.');

  // 4. Check warehouse stats & trigger exposures + results refresh
  await new Promise((r) => setTimeout(r, 1500));
  const whRes = await fetch(`${apiUrl}environments/${devEnvKey}/warehouse-connections/`, { headers: adminHeaders });
  const whJson = await whRes.json();
  const whAfterList = Array.isArray(whJson) ? whJson : whJson.results ?? [];
  console.log('Warehouse stats after flush:', whAfterList.map((w: Record<string, unknown>) => ({
    id: w.id,
    status: w.status,
    total_events_received: w.total_events_received,
    unique_events_count: w.unique_events_count,
    last_event_received_at: w.last_event_received_at,
  })));

  const expRefreshRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/${experiment!.id}/exposures/refresh/`, {
    method: 'POST',
    headers: adminHeaders,
  });
  console.log('Exposures refresh status:', expRefreshRes.status);

  const resRefreshRes = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/${experiment!.id}/results/refresh/`, {
    method: 'POST',
    headers: adminHeaders,
  });
  console.log('Results refresh status:', resRefreshRes.status);

  // Poll up to 15 seconds for task_processor to compute Bayesian results
  let resultsPayload: unknown = null;
  for (let attempt = 1; attempt <= 10; attempt++) {
    await new Promise((r) => setTimeout(r, 1500));
    const resGet = await fetch(`${apiUrl}environments/${devEnvKey}/experiments/${experiment!.id}/results/`, {
      headers: adminHeaders,
    });
    resultsPayload = await resGet.json();
    const resultsObj = (resultsPayload as { results?: { status?: string } | null })?.results;
    if (resultsObj && resultsObj.status !== 'pending' && resultsObj.status !== 'computing') {
      break;
    }
  }
  console.log('Experiment results response:', JSON.stringify(resultsPayload, null, 2));
}

main().catch((err) => {
  console.error('SMOKE_TEST_FAILED:', err instanceof Error ? err.message : err);
  process.exit(1);
});
