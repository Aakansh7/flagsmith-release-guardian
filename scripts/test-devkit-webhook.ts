import crypto from 'node:crypto';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { loadConfig } from '@release-guardian/shared';
import { createConsoleApp } from '../apps/console/src/server.js';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`WEBHOOK_TEST_FAILED: ${msg}`);
  }
}

function signPayload(secret: string, rawBody: string, withPrefix = true): string {
  const hex = crypto.createHmac('sha256', secret).update(rawBody, 'utf8').digest('hex');
  return withPrefix ? `sha256=${hex}` : hex;
}

async function run() {
  const cfg = loadConfig();
  const testSecret = 'whsec_test_devkit_hmac_secret_9a8b7c6d';

  const samplePayload = {
    event_type: 'FLAG_UPDATED',
    data: {
      new_state: {
        enabled: true,
        feature_state_value: 'control',
        feature: { name: 'checkout_experience' },
      },
      environment: { name: 'Development' },
      changed_by: 'webhook_test_runner',
    },
  };
  const rawPayload = JSON.stringify(samplePayload);

  // =========================================================================
  // Suite A: DEVKIT_WEBHOOK_SECRET IS CONFIGURED -> strict HMAC-SHA256 checks
  // =========================================================================
  const authApp = createConsoleApp(cfg, { webhookSecret: testSecret });
  const authSrv = await new Promise<Server>((resolve) => {
    const s = authApp.app.listen(0, () => resolve(s));
  });
  const authBase = `http://127.0.0.1:${(authSrv.address() as AddressInfo).port}`;

  try {
    // 1. Missing signature -> HTTP 401 & not stored
    const missingSigRes = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawPayload,
    });
    const missingSigBody = (await missingSigRes.json()) as { ok: boolean; error?: string };
    assert(missingSigRes.status === 401 && missingSigBody.ok === false, `Expected 401 for missing signature, got ${missingSigRes.status}`);
    assert(!String(missingSigBody.error).includes(testSecret), 'Error leaked webhook secret');
    console.log('PASS (missing signature with secret -> HTTP 401)');

    // 2. Invalid signature (wrong HMAC / wrong secret) -> HTTP 401 & not stored
    const wrongHex = signPayload('wrong_secret_value_00000000000000', rawPayload, true);
    const invalidSigRes = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flagsmith-Signature': wrongHex,
      },
      body: rawPayload,
    });
    const invalidSigBody = (await invalidSigRes.json()) as { ok: boolean; error?: string };
    assert(invalidSigRes.status === 401 && invalidSigBody.ok === false, `Expected 401 for invalid signature, got ${invalidSigRes.status}`);
    assert(!String(invalidSigBody.error).includes(testSecret), 'Error leaked webhook secret');
    console.log('PASS (invalid signature -> HTTP 401)');

    // 3. Malformed signatures (non-hex, short hex, blank) -> HTTP 401 safely without crash
    for (const badHeader of ['not-valid-hex', 'sha256=1234abcd', `sha256=${'z'.repeat(64)}`, '   ']) {
      const malformedRes = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Flagsmith-Signature': badHeader,
        },
        body: rawPayload,
      });
      assert(malformedRes.status === 401, `Expected 401 for malformed signature "${badHeader}", got ${malformedRes.status}`);
    }
    console.log('PASS (malformed signatures safely rejected -> HTTP 401)');

    // Verify zero rejected events were stored before valid call
    const feedBefore = (await (await fetch(`${authBase}/api/devkit/audit-feed`)).json()) as {
      feed: {
        webhooksReceivedCount: number;
        webhookAuth: { configured: boolean; mode: string; note: string };
      };
    };
    assert(feedBefore.feed.webhooksReceivedCount === 0, `Expected 0 stored events after 401s, got ${feedBefore.feed.webhooksReceivedCount}`);
    assert(feedBefore.feed.webhookAuth.configured === true && feedBefore.feed.webhookAuth.mode === 'hmac_sha256_enforced', 'Expected hmac_sha256_enforced auth status');
    console.log('PASS (rejected webhooks never stored in audit-feed)');

    // 4. Signed invalid payload structure -> HTTP 400 & not stored
    const badBodyRaw = JSON.stringify({ event_type: '', data: null });
    const badBodyRes = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flagsmith-Signature': signPayload(testSecret, badBodyRaw, true),
      },
      body: badBodyRaw,
    });
    assert(badBodyRes.status === 400, `Expected 400 for invalid webhook payload schema, got ${badBodyRes.status}`);
    console.log('PASS (signed malformed payload rejected -> HTTP 400)');

    // 5. Valid signature (`sha256=<hex>` and bare `<hex>`) -> HTTP 202 & event stored
    const validRes1 = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flagsmith-Signature': signPayload(testSecret, rawPayload, true),
      },
      body: rawPayload,
    });
    const validBody1 = (await validRes1.json()) as {
      ok: boolean;
      authenticated: boolean;
      authMode: string;
      received: { authenticated: boolean; signatureValid: boolean | null };
    };
    assert(validRes1.status === 202 && validBody1.ok === true, `Expected 202 for valid sha256= signature, got ${validRes1.status}`);
    assert(validBody1.authenticated === true && validBody1.received.signatureValid === true, 'Expected authenticated=true & signatureValid=true');

    const validRes2 = await fetch(`${authBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-Flagsmith-Signature': signPayload(testSecret, rawPayload, false),
      },
      body: rawPayload,
    });
    assert(validRes2.status === 202, `Expected 202 for bare hex signature, got ${validRes2.status}`);

    const feedAfter = (await (await fetch(`${authBase}/api/devkit/audit-feed`)).json()) as {
      feed: { webhooksReceivedCount: number; webhooks: Array<{ summary: string }> };
    };
    assert(feedAfter.feed.webhooksReceivedCount === 2, `Expected exactly 2 stored valid webhooks, got ${feedAfter.feed.webhooksReceivedCount}`);
    assert(!JSON.stringify(feedAfter).includes(testSecret), 'Audit feed must never expose secret');
    console.log('PASS (valid HMAC signatures -> HTTP 202 and stored in audit-feed)');

    // 6. Internal governance recording still works cleanly when webhook secret is configured
    authApp.webhookSink.recordInternalGovernanceEvent({
      event_type: 'AUDIT_LOG_CREATED',
      data: {
        log: 'Internal governance event with webhook secret configured',
        environment: { name: 'Development' },
        changed_by: 'human_reviewer',
      },
    });
    assert(authApp.webhookSink.getReceivedWebhooks().length === 3, 'Internal governance event should be recorded');
    console.log('PASS (internal governance events preserved when webhook secret configured)');
  } finally {
    await authApp.experimentLab.close();
    await new Promise<void>((resolve) => authSrv.close(() => resolve()));
  }

  // =========================================================================
  // Suite B: NO DEVKIT_WEBHOOK_SECRET -> local dev mode explicitly unauthenticated
  // =========================================================================
  const devApp = createConsoleApp(cfg, { webhookSecret: null });
  const devSrv = await new Promise<Server>((resolve) => {
    const s = devApp.app.listen(0, () => resolve(s));
  });
  const devBase = `http://127.0.0.1:${(devSrv.address() as AddressInfo).port}`;

  try {
    const devRes = await fetch(`${devBase}/api/devkit/webhooks/flagsmith`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawPayload,
    });
    const devBody = (await devRes.json()) as {
      ok: boolean;
      authenticated: boolean;
      authMode: string;
      warning?: string;
      received: { authenticated: boolean; authStatus: string; signatureValid: boolean | null };
    };
    assert(devRes.status === 202 && devBody.ok === true, `Expected 202 in unconfigured dev mode, got ${devRes.status}`);
    assert(devBody.authenticated === false && devBody.received.authenticated === false, 'Must NEVER claim authenticated when no secret is set');
    assert(devBody.authMode === 'disabled_unauthenticated_dev' && devBody.received.signatureValid === null, 'Must report disabled_unauthenticated_dev and signatureValid=null');
    assert(typeof devBody.warning === 'string' && devBody.warning.toLowerCase().includes('disabled'), 'Must warn that webhook auth is disabled');

    const devFeed = (await (await fetch(`${devBase}/api/devkit/audit-feed`)).json()) as {
      feed: {
        webhooksReceivedCount: number;
        webhookAuth: { configured: boolean; mode: string; note: string };
      };
    };
    assert(devFeed.feed.webhooksReceivedCount === 1, 'Dev webhook should be stored cleanly');
    assert(devFeed.feed.webhookAuth.configured === false && devFeed.feed.webhookAuth.mode === 'disabled_dev_only', 'Feed must report webhook auth disabled');
    console.log('PASS (no configured secret -> HTTP 202 local dev mode with explicit unauthenticated notice)');
  } finally {
    await devApp.experimentLab.close();
    await new Promise<void>((resolve) => devSrv.close(() => resolve()));
  }
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
