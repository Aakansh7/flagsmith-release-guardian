import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FlagsmithAdminClient, loadConfig } from '@release-guardian/shared';

function assert(cond: boolean, msg: string): void {
  if (!cond) {
    throw new Error(`SKILL_COMPLIANCE_FAILED: ${msg}`);
  }
}

function parseSimpleYamlFrontmatter(raw: string): { frontmatter: Record<string, unknown>; body: string } {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/);
  assert(Boolean(match), 'SKILL.md must start with YAML frontmatter enclosed by --- delimiters');
  const yamlText = match![1];
  const body = match![2];

  const frontmatter: Record<string, unknown> = {};
  let currentMapKey: string | null = null;

  for (const line of yamlText.split(/\r?\n/)) {
    if (!line.trim() || line.trim().startsWith('#')) continue;
    const indented = line.match(/^\s{2,}([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (indented && currentMapKey) {
      const target = (frontmatter[currentMapKey] ?? {}) as Record<string, string>;
      target[indented[1]] = indented[2].replace(/^["']|["']$/g, '').trim();
      frontmatter[currentMapKey] = target;
      continue;
    }
    const top = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    assert(Boolean(top), `Invalid YAML frontmatter line: ${line}`);
    const key = top![1];
    const val = top![2].trim();
    if (val === '') {
      currentMapKey = key;
      frontmatter[key] = {};
    } else {
      currentMapKey = null;
      frontmatter[key] = val.replace(/^["']|["']$/g, '');
    }
  }

  return { frontmatter, body };
}

async function run() {
  const skillDir = path.resolve(process.cwd(), 'skills/flagsmith-release-guardian');
  const skillMdPath = path.join(skillDir, 'SKILL.md');
  assert(fs.existsSync(skillMdPath), 'SKILL.md missing');

  const rawSkill = fs.readFileSync(skillMdPath, 'utf8');
  const { frontmatter, body } = parseSimpleYamlFrontmatter(rawSkill);

  // 1. Validate Agent Skills specification frontmatter schema
  const name = String(frontmatter.name || '');
  const description = String(frontmatter.description || '');
  const compatibility = frontmatter.compatibility ? String(frontmatter.compatibility) : '';
  const metadata = frontmatter.metadata as Record<string, unknown> | undefined;

  assert(name.length >= 1 && name.length <= 64, 'name must be 1..64 characters');
  assert(/^[a-z0-9]+(-[a-z0-9]+)*$/.test(name), `name "${name}" must match lowercase alphanumeric/hyphen spec`);
  assert(name === path.basename(skillDir), `name "${name}" must match parent directory "${path.basename(skillDir)}"`);
  assert(description.length >= 1 && description.length <= 1024, 'description must be 1..1024 characters');
  if (compatibility) {
    assert(compatibility.length <= 500, 'compatibility must be <= 500 characters');
  }
  if (metadata) {
    for (const [k, v] of Object.entries(metadata)) {
      assert(typeof v === 'string' && v.length > 0, `metadata.${k} must be a non-empty string`);
    }
  }
  console.log('PASS (Agent Skills YAML frontmatter spec valid):', { name, descriptionLength: description.length });

  // 2. Verify all relative markdown file/script references exist on disk
  const linkMatches = [...body.matchAll(/\]\(([^)#?\s]+)\)/g)].map((m) => m[1]);
  assert(linkMatches.length >= 4, 'Expected progressive disclosure links to references/ and scripts/');
  for (const relLink of linkMatches) {
    if (relLink.startsWith('http://') || relLink.startsWith('https://')) continue;
    const resolved = path.resolve(skillDir, relLink);
    assert(fs.existsSync(resolved), `Referenced path does not exist: ${relLink} -> ${resolved}`);
  }
  console.log('PASS (All referenced files exist on disk):', linkMatches);

  // 3. Verify mandatory safety & workflow rules in SKILL.md
  assert(
    body.includes('even if a human approves') && body.includes('Only `Development` mutations are permitted'),
    'SKILL.md must explicitly prohibit Production mutations even with human approval',
  );
  assert(
    body.includes('flagsmith eval') && body.includes('--identity'),
    'SKILL.md must require stable test identity evaluation after experiment completion',
  );
  assert(
    body.includes('HOLD_AND_COLLECT_DATA') && body.includes('Sufficient sample size') && body.includes('Regression check'),
    'SKILL.md must enforce multi-factor rollout evidence + HOLD_AND_COLLECT_DATA',
  );
  assert(
    body.includes('Reference check') && body.includes('Environment check') && body.includes('Experiment check'),
    'SKILL.md must enforce multi-gate stale-flag cleanup',
  );
  const lineCount = rawSkill.split(/\r?\n/).length;
  assert(lineCount <= 120, `SKILL.md should stay concise via progressive disclosure (got ${lineCount} lines)`);
  console.log(`PASS (SKILL.md rules & conciseness verified: ${lineCount} lines)`);

  // 4. Execute bundled skill scripts read-only
  const preflightOut = JSON.parse(
    execFileSync('node', ['skills/flagsmith-release-guardian/scripts/preflight.mjs'], { encoding: 'utf8' }),
  );
  assert(preflightOut.ok === true && preflightOut.productionLocked === true, 'preflight.mjs failed');
  console.log('PASS (preflight.mjs):', preflightOut);

  const scanOut = JSON.parse(
    execFileSync('node', ['skills/flagsmith-release-guardian/scripts/scan-stale-flags.mjs'], { encoding: 'utf8' }),
  );
  assert(scanOut.filesScanned > 0 && Array.isArray(scanOut.flags) && scanOut.flags.length > 0, 'scan-stale-flags.mjs failed');
  console.log('PASS (scan-stale-flags.mjs):', scanOut);

  // 5. Verify documented `flagsmith eval --identity` command works read-only
  const cfg = loadConfig();
  const evalOut = JSON.parse(
    execFileSync(
      cfg.cliBinaryPath,
      [
        'eval',
        'checkout_experience',
        '--api-url',
        cfg.flagsmithBaseUrl,
        '--sdk-api-url',
        cfg.flagsmithBaseUrl,
        '-p',
        cfg.projectId || '1',
        '-e',
        cfg.devEnvironmentKey || '',
        '--identity',
        'stable_smoke_user_01',
        '--json',
      ],
      {
        env: { ...process.env, FLAGSMITH_API_KEY_localhost_8000: cfg.flagsmithApiKey || '' },
        encoding: 'utf8',
      },
    ),
  );
  assert(evalOut.name === 'checkout_experience' && typeof evalOut.enabled === 'boolean', 'flagsmith eval check failed');
  console.log('PASS (flagsmith eval --identity):', evalOut);

  // 6. Confirm Production remains untouched
  const admin = new FlagsmithAdminClient(cfg);
  const prodExps = await admin.request<{ count: number }>(`environments/${cfg.prodEnvironmentKey}/experiments/`);
  assert(prodExps.count === 0, `Expected 0 Production experiments, got ${prodExps.count}`);
  console.log('PASS (Production untouched: 0 experiments)');
}

run().catch((err) => {
  console.error(err);
  process.exit(1);
});
