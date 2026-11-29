#!/usr/bin/env node
import 'dotenv/config';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const rawApiUrl = (process.env.FLAGSMITH_API_URL || 'http://localhost:8000/api/v1/').trim();
const apiUrl = rawApiUrl.endsWith('/') ? rawApiUrl : `${rawApiUrl}/`;
const baseUrl = apiUrl.replace(/\/api\/v1\/?$/, '');
const hostVar = `FLAGSMITH_API_KEY_${new URL(baseUrl).host.replace(/[^a-zA-Z0-9]/g, '_')}`;

const localCli = process.env.USERPROFILE
  ? path.join(process.env.USERPROFILE, '.local', 'bin', 'flagsmith.exe')
  : 'flagsmith';
const cliBin = fs.existsSync(localCli) ? localCli : 'flagsmith';

const ROOTS = ['apps', 'packages', 'scripts'];
const CODE_EXT = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORE = new Set(['node_modules', '.git', 'dist', 'build', '.venv']);
const SDK_CALL_REGEX =
  /\b(getExperimentFlag|getFlag|isFeatureEnabled|getFeatureValue|hasFeature|trackExposureEvent)\s*\(\s*([^,\n)]+)/g;
const CLI_EVAL_REGEX = /['"](?:eval|get)['"]\s*,\s*['"]([a-zA-Z0-9_.-]+)['"]/g;

function walk(dir, out = []) {
  if (!fs.existsSync(dir)) return out;
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE.has(e.name)) continue;
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.isFile() && CODE_EXT.has(path.extname(e.name))) out.push(p);
  }
  return out;
}

function extractSameFileConstants(content) {
  const simpleVars = new Map();
  const objectProps = new Map();
  const varRegex =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=;\n]+)?\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
  let vm;
  while ((vm = varRegex.exec(content)) !== null) {
    simpleVars.set(vm[1], vm[2]);
  }
  const objRegex =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[^=;\n]+)?=\s*\{([\s\S]*?)\}/g;
  let om;
  while ((om = objRegex.exec(content)) !== null) {
    const propRegex = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    let pm;
    while ((pm = propRegex.exec(om[2])) !== null) {
      objectProps.set(`${om[1]}.${pm[1]}`, pm[2]);
    }
  }
  return { simpleVars, objectProps };
}

function listFlagsForEnv(envKey) {
  const raw = execFileSync(
    cliBin,
    [
      '--api-url',
      baseUrl,
      '--project',
      process.env.FLAGSMITH_PROJECT_ID || '1',
      '--environment',
      envKey,
      '--json',
      'flag',
      'list',
    ],
    { env: { ...process.env, [hostVar]: process.env.FLAGSMITH_API_KEY || '' }, encoding: 'utf8' },
  );
  return JSON.parse(raw);
}

function hasProdDependency(prodFlag) {
  if (!prodFlag) return false;
  if (prodFlag.enabled) return true;
  if ((prodFlag.segment_overrides ?? 0) > 0) return true;
  if ((prodFlag.identity_overrides ?? 0) > 0) return true;
  if (Array.isArray(prodFlag.variants) && prodFlag.variants.some((v) => Number(v.weight) > 0)) {
    return true;
  }
  return false;
}

function selectNewestExperiment(experiments, featureName, featureId) {
  const matching = experiments
    .filter((e) => {
      if (typeof e.feature === 'number') return featureId !== undefined && e.feature === featureId;
      if (e.feature && typeof e.feature === 'object') {
        if (e.feature.name === featureName) return true;
        if (featureId !== undefined && e.feature.id === featureId) return true;
      }
      return false;
    })
    .sort((a, b) => (b.id !== a.id ? b.id - a.id : String(b.started_at || '').localeCompare(String(a.started_at || ''))));
  if (matching.length === 0) return null;
  return matching.find((e) => e.status === 'running' || e.status === 'paused') || matching[0];
}

async function main() {
  const files = ROOTS.flatMap((r) => walk(path.join(process.cwd(), r)));
  const codeRefs = new Map();
  const dynamicRefs = [];

  for (const f of files) {
    const rel = path.relative(process.cwd(), f).replace(/\\/g, '/');
    if (rel.includes('stale-scanner.ts') || rel.includes('test-stale-scanner.ts')) continue;
    const content = fs.readFileSync(f, 'utf8');
    const { simpleVars, objectProps } = extractSameFileConstants(content);

    content.split(/\r?\n/).forEach((line, idx) => {
      const trimmed = line.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) return;

      SDK_CALL_REGEX.lastIndex = 0;
      let m;
      while ((m = SDK_CALL_REGEX.exec(line)) !== null) {
        const method = m[1];
        const arg = m[2].trim();
        const lit = arg.match(/^['"]([a-zA-Z0-9_.-]+)['"]$/);
        if (lit) {
          const list = codeRefs.get(lit[1]) || [];
          list.push(`${rel}:${idx + 1}`);
          codeRefs.set(lit[1], list);
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(arg) && simpleVars.has(arg)) {
          const name = simpleVars.get(arg);
          const list = codeRefs.get(name) || [];
          list.push(`${rel}:${idx + 1}`);
          codeRefs.set(name, list);
        } else if (/^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(arg) && objectProps.has(arg)) {
          const name = objectProps.get(arg);
          const list = codeRefs.get(name) || [];
          list.push(`${rel}:${idx + 1}`);
          codeRefs.set(name, list);
        } else if (!/^[A-Za-z_$][A-Za-z0-9_$]*\??\s*:/.test(arg)) {
          dynamicRefs.push({ file: rel, line: idx + 1, method, expression: arg });
        }
      }

      CLI_EVAL_REGEX.lastIndex = 0;
      let cm;
      while ((cm = CLI_EVAL_REGEX.exec(line)) !== null) {
        const list = codeRefs.get(cm[1]) || [];
        list.push(`${rel}:${idx + 1}`);
        codeRefs.set(cm[1], list);
      }
    });
  }

  const devKey = process.env.FLAGSMITH_DEV_ENVIRONMENT_KEY || '';
  const prodKey = process.env.FLAGSMITH_PROD_ENVIRONMENT_KEY || '';
  const devFlags = listFlagsForEnv(devKey);

  let prodLookupOk = false;
  let prodFlags = [];
  if (prodKey) {
    try {
      prodFlags = listFlagsForEnv(prodKey);
      prodLookupOk = true;
    } catch {
      prodLookupOk = false;
    }
  }
  const prodMap = new Map(prodFlags.map((f) => [f.feature, f]));

  const headers = { Authorization: `Api-Key ${process.env.FLAGSMITH_API_KEY || ''}` };
  const [expRes, featRes] = await Promise.all([
    fetch(`${apiUrl}environments/${devKey}/experiments/`, { headers }),
    fetch(`${apiUrl}projects/${process.env.FLAGSMITH_PROJECT_ID || '1'}/features/`, { headers }),
  ]);
  const expJson = expRes.ok ? await expRes.json() : { results: [] };
  const devExperiments = Array.isArray(expJson) ? expJson : expJson.results || [];
  const featJson = featRes.ok ? await featRes.json() : { results: [] };
  const featIdMap = new Map((featJson.results || []).map((f) => [f.name, f.id]));

  const flags = devFlags.map((f) => {
    const refs = codeRefs.get(f.feature) || [];
    const prod = prodMap.get(f.feature);
    const prodDep = prodLookupOk ? hasProdDependency(prod) : null;
    const latestExp = selectNewestExperiment(devExperiments, f.feature, featIdMap.get(f.feature));
    const hasActiveExp = Boolean(latestExp && (latestExp.status === 'running' || latestExp.status === 'paused'));

    let status;
    if (!prodLookupOk) status = 'NEEDS_REVIEW';
    else if (hasActiveExp) status = 'HEALTHY_EXPERIMENT';
    else if (refs.length > 0) status = 'ACTIVE_CODE_REFERENCE';
    else if (prodDep) status = 'PRODUCTION_DEPENDENCY';
    else if (dynamicRefs.length > 0) status = 'NEEDS_REVIEW';
    else status = 'CANDIDATE_CLEANUP';

    return {
      feature: f.feature,
      devEnabled: f.enabled,
      prodReadOnlyEnabled: prod ? prod.enabled : null,
      prodReadOnlyValue: prod ? prod.value : null,
      experimentId: latestExp ? latestExp.id : null,
      experimentStatus: latestExp ? latestExp.status : null,
      references: refs,
      status,
      cleanupAllowedInDevOnlyWithApproval: status === 'CANDIDATE_CLEANUP',
      productionImmutable: true,
    };
  });

  console.log(
    JSON.stringify(
      {
        scannedRoots: ROOTS,
        filesScanned: files.length,
        environmentsChecked: prodLookupOk ? ['Development', 'Production (read-only)'] : ['Development'],
        productionLookupOk: prodLookupOk,
        dynamicReferencesCount: dynamicRefs.length,
        limitations: [
          'Scans JS/TS files under apps/, packages/, scripts/ for inline literals and simple same-file constants.',
          'Arbitrary dynamic expressions trigger NEEDS_REVIEW; Production dependencies always block cleanup.',
        ],
        flags,
      },
      null,
      2,
    ),
  );
}

main().catch((err) => {
  console.error('SCAN_FAILED:', err instanceof Error ? err.message : String(err));
  process.exit(1);
});
