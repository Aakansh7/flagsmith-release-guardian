import fs from 'node:fs';
import path from 'node:path';
import {
  CliFlagSummary,
  ExperimentSummary,
  FlagsmithAdminClient,
  GuardianConfig,
  loadConfig,
} from '@release-guardian/shared';

export interface FlagCodeReference {
  flagName: string;
  file: string;
  line: number;
  snippet: string;
  resolution: 'string_literal' | 'local_constant' | 'object_constant' | 'cli_literal';
}

export interface UnresolvedDynamicReference {
  file: string;
  line: number;
  method: string;
  expression: string;
  snippet: string;
}

export type FlagHealthClassification =
  | 'HEALTHY_EXPERIMENT'
  | 'ACTIVE_CODE_REFERENCE'
  | 'PRODUCTION_DEPENDENCY'
  | 'CANDIDATE_CLEANUP'
  | 'NEEDS_REVIEW';

export interface ScannedFlagReport {
  flagName: string;
  classification: FlagHealthClassification;
  enabledInDev: boolean | null;
  enabledInProd: boolean | null;
  prodValue: unknown;
  hasProdDependency: boolean | null;
  experimentId: number | null;
  experimentStatus: string | null;
  referenceCount: number;
  references: FlagCodeReference[];
  safeToCleanupInDev: boolean;
  recommendation: string;
}

export interface StaleScanSummary {
  scannedAt: string;
  scannedRoots: string[];
  filesScanned: number;
  environmentStatus: {
    developmentLookupOk: boolean;
    productionLookupOk: boolean;
    productionError: string | null;
  };
  dynamicReferences: UnresolvedDynamicReference[];
  limitations: string[];
  flags: ScannedFlagReport[];
}

export interface ScannerDataSource {
  listDevFlags(): Promise<CliFlagSummary[]>;
  listProdFlags(): Promise<CliFlagSummary[]>;
  listDevExperiments(): Promise<ExperimentSummary[]>;
  listProjectFeatures(): Promise<Array<{ id: number; name: string }>>;
}

const SCANNED_ROOTS = ['apps', 'packages', 'scripts'];
const CODE_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs']);
const IGNORE_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.venv']);

const SDK_CALL_REGEX =
  /\b(getExperimentFlag|getFlag|isFeatureEnabled|getFeatureValue|hasFeature|trackExposureEvent)\s*\(\s*([^,\n)]+)/g;

const CLI_LITERAL_EVAL_REGEX =
  /['"](?:eval|get)['"]\s*,\s*['"]([a-zA-Z0-9_.-]+)['"]/g;

export const SCANNER_LIMITATIONS: string[] = [
  'Static scanner analyzes .ts/.tsx/.js/.jsx/.mjs/.cjs files under apps/, packages/, and scripts/.',
  'Resolves inline string literals and simple same-file constant/object-property bindings; it does NOT perform full cross-module AST evaluation or dataflow analysis.',
  'Flags referenced via dynamic expressions, computed variables, templates, or external config cannot be statically proven unused and force NEEDS_REVIEW.',
  'Production dependency checks are strictly read-only; Production must NEVER be mutated.',
];

function collectCodeFiles(dir: string, out: string[]): void {
  if (!fs.existsSync(dir)) return;
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      collectCodeFiles(full, out);
    } else if (entry.isFile() && CODE_EXTENSIONS.has(path.extname(entry.name))) {
      out.push(full);
    }
  }
}

function stripStringQuotes(token: string): string | null {
  const m = token.trim().match(/^['"]([a-zA-Z0-9_.-]+)['"]$/);
  return m ? m[1] : null;
}

function extractSameFileConstants(content: string): {
  simpleVars: Map<string, string>;
  objectProps: Map<string, string>;
} {
  const simpleVars = new Map<string, string>();
  const objectProps = new Map<string, string>();

  const varRegex =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)(?:\s*:\s*[^=;\n]+)?\s*=\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
  let vm: RegExpExecArray | null;
  while ((vm = varRegex.exec(content)) !== null) {
    simpleVars.set(vm[1], vm[2]);
  }

  const objRegex =
    /\b(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*(?::\s*[^=;\n]+)?=\s*\{([\s\S]*?)\}/g;
  let om: RegExpExecArray | null;
  while ((om = objRegex.exec(content)) !== null) {
    const objName = om[1];
    const body = om[2];
    const propRegex = /\b([A-Za-z_$][A-Za-z0-9_$]*)\s*:\s*['"]([a-zA-Z0-9_.-]+)['"]/g;
    let pm: RegExpExecArray | null;
    while ((pm = propRegex.exec(body)) !== null) {
      objectProps.set(`${objName}.${pm[1]}`, pm[2]);
    }
  }

  return { simpleVars, objectProps };
}

export function scanCodeReferences(workspaceRoot: string): {
  filesScanned: number;
  referencesByFlag: Map<string, FlagCodeReference[]>;
  dynamicReferences: UnresolvedDynamicReference[];
} {
  const files: string[] = [];
  for (const r of SCANNED_ROOTS) {
    collectCodeFiles(path.join(workspaceRoot, r), files);
  }

  const referencesByFlag = new Map<string, FlagCodeReference[]>();
  const dynamicReferences: UnresolvedDynamicReference[] = [];

  for (const filePath of files) {
    const rel = path.relative(workspaceRoot, filePath).replace(/\\/g, '/');
    // Skip scanner implementation & self-tests so regex definitions are not treated as flag calls
    if (rel.includes('stale-scanner.ts') || rel.includes('test-stale-scanner.ts')) {
      continue;
    }

    const content = fs.readFileSync(filePath, 'utf8');
    const { simpleVars, objectProps } = extractSameFileConstants(content);
    const lines = content.split(/\r?\n/);

    const addRef = (ref: FlagCodeReference) => {
      const list = referencesByFlag.get(ref.flagName) ?? [];
      list.push(ref);
      referencesByFlag.set(ref.flagName, list);
    };

    lines.forEach((lineText, idx) => {
      const trimmed = lineText.trim();
      if (trimmed.startsWith('//') || trimmed.startsWith('*') || trimmed.startsWith('/*')) {
        return;
      }

      SDK_CALL_REGEX.lastIndex = 0;
      let match: RegExpExecArray | null;
      while ((match = SDK_CALL_REGEX.exec(lineText)) !== null) {
        const method = match[1];
        const rawArg = match[2].trim();
        const lineNum = idx + 1;
        const snippet = trimmed.slice(0, 140);

        const literal = stripStringQuotes(rawArg);
        if (literal) {
          addRef({ flagName: literal, file: rel, line: lineNum, snippet, resolution: 'string_literal' });
          continue;
        }

        if (/^[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawArg) && simpleVars.has(rawArg)) {
          addRef({
            flagName: simpleVars.get(rawArg)!,
            file: rel,
            line: lineNum,
            snippet,
            resolution: 'local_constant',
          });
          continue;
        }

        if (
          /^[A-Za-z_$][A-Za-z0-9_$]*\.[A-Za-z_$][A-Za-z0-9_$]*$/.test(rawArg) &&
          objectProps.has(rawArg)
        ) {
          addRef({
            flagName: objectProps.get(rawArg)!,
            file: rel,
            line: lineNum,
            snippet,
            resolution: 'object_constant',
          });
          continue;
        }

        // Ignore interface/method declarations like `getFlag(name: string)`
        if (/^[A-Za-z_$][A-Za-z0-9_$]*\??\s*:/.test(rawArg)) {
          continue;
        }

        dynamicReferences.push({
          file: rel,
          line: lineNum,
          method,
          expression: rawArg,
          snippet,
        });
      }

      CLI_LITERAL_EVAL_REGEX.lastIndex = 0;
      let cliMatch: RegExpExecArray | null;
      while ((cliMatch = CLI_LITERAL_EVAL_REGEX.exec(lineText)) !== null) {
        addRef({
          flagName: cliMatch[1],
          file: rel,
          line: idx + 1,
          snippet: trimmed.slice(0, 140),
          resolution: 'cli_literal',
        });
      }
    });
  }

  return { filesScanned: files.length, referencesByFlag, dynamicReferences };
}

function matchesExperimentFeature(
  exp: ExperimentSummary,
  flagName: string,
  featureId: number | undefined,
): boolean {
  if (typeof exp.feature === 'number') {
    return featureId !== undefined && exp.feature === featureId;
  }
  if (exp.feature && typeof exp.feature === 'object') {
    if (typeof exp.feature.name === 'string' && exp.feature.name === flagName) {
      return true;
    }
    if (featureId !== undefined && typeof exp.feature.id === 'number' && exp.feature.id === featureId) {
      return true;
    }
  }
  return false;
}

/**
 * Selects the newest matching experiment deterministically regardless of API return order.
 * Any active (`running` or `paused`) experiment takes precedence; otherwise selects highest ID.
 */
export function selectNewestExperimentForFlag(
  experiments: ExperimentSummary[],
  flagName: string,
  featureId: number | undefined,
): ExperimentSummary | null {
  const matching = experiments
    .filter((e) => matchesExperimentFeature(e, flagName, featureId))
    .sort((a, b) => {
      if (b.id !== a.id) return b.id - a.id;
      const bTs = b.started_at || b.ended_at || '';
      const aTs = a.started_at || a.ended_at || '';
      return bTs.localeCompare(aTs);
    });

  if (matching.length === 0) return null;
  const active = matching.find((e) => e.status === 'running' || e.status === 'paused');
  return active ?? matching[0];
}

function hasProductionDependency(prodFlag: CliFlagSummary | undefined): boolean {
  if (!prodFlag) return false;
  if (prodFlag.enabled) return true;
  if ((prodFlag.segment_overrides ?? 0) > 0) return true;
  if ((prodFlag.identity_overrides ?? 0) > 0) return true;
  if (Array.isArray(prodFlag.variants) && prodFlag.variants.some((v) => Number(v.weight) > 0)) {
    return true;
  }
  return false;
}

function buildDefaultDataSource(cfg: GuardianConfig): ScannerDataSource {
  const admin = new FlagsmithAdminClient(cfg);
  return {
    listDevFlags: () => admin.listDevFlagsViaCli(),
    listProdFlags: () => admin.listProdFlagsReadOnlyViaCli(),
    listDevExperiments: () => admin.listDevExperiments(),
    listProjectFeatures: async () => {
      const res = await admin.request<{ results?: Array<{ id: number; name: string }> }>(
        `projects/${cfg.projectId}/features/`,
      );
      return res.results ?? [];
    },
  };
}

/**
 * Scans workspace source files across apps/, packages/, and scripts/ and cross-references them
 * against read-only Development and Production Flagsmith states plus Development experiments.
 */
export async function scanCodebaseFlags(
  workspaceRoot: string = process.cwd(),
  cfg: GuardianConfig = loadConfig(),
  customSource?: ScannerDataSource,
): Promise<StaleScanSummary> {
  const source = customSource ?? buildDefaultDataSource(cfg);
  const { filesScanned, referencesByFlag, dynamicReferences } = scanCodeReferences(workspaceRoot);

  let devLookupOk = true;
  let devFlags: CliFlagSummary[] = [];
  try {
    devFlags = await source.listDevFlags();
  } catch {
    devLookupOk = false;
  }

  let prodLookupOk = true;
  let productionError: string | null = null;
  let prodFlags: CliFlagSummary[] = [];
  try {
    prodFlags = await source.listProdFlags();
  } catch (err) {
    prodLookupOk = false;
    productionError = err instanceof Error ? err.message : String(err);
  }

  const experiments = await source.listDevExperiments().catch(() => []);
  const projectFeatures = await source.listProjectFeatures().catch(() => []);
  const featureIdByName = new Map<string, number>();
  for (const f of projectFeatures) {
    featureIdByName.set(f.name, f.id);
  }

  const prodByName = new Map<string, CliFlagSummary>(prodFlags.map((f) => [f.feature, f]));
  const reports: ScannedFlagReport[] = [];
  const seen = new Set<string>();

  for (const devFlag of devFlags) {
    seen.add(devFlag.feature);
    const refs = referencesByFlag.get(devFlag.feature) ?? [];
    const prodFlag = prodByName.get(devFlag.feature);
    const hasProdDep = prodLookupOk ? hasProductionDependency(prodFlag) : null;
    const featureId = featureIdByName.get(devFlag.feature);
    const latestExp = selectNewestExperimentForFlag(experiments, devFlag.feature, featureId);
    const hasActiveExp = Boolean(
      latestExp && (latestExp.status === 'running' || latestExp.status === 'paused'),
    );

    let classification: FlagHealthClassification;
    let recommendation: string;

    if (!devLookupOk || !prodLookupOk) {
      classification = 'NEEDS_REVIEW';
      recommendation = `Production flag lookup failed (${productionError ?? 'unknown error'}). Cannot classify as safe for cleanup without verified read-only Production state.`;
    } else if (hasActiveExp && latestExp) {
      classification = 'HEALTHY_EXPERIMENT';
      recommendation = `Active experiment #${latestExp.id} (${latestExp.status}) is in progress; keep flag until decided.`;
    } else if (refs.length > 0) {
      classification = 'ACTIVE_CODE_REFERENCE';
      const prodNote = hasProdDep
        ? 'Production flag is enabled/configured (Production remains immutable).'
        : 'Production flag is currently off.';
      const expNote =
        latestExp?.status === 'completed'
          ? `Latest experiment #${latestExp.id} is completed, but ${refs.length} code reference(s) still depend on this flag.`
          : `${refs.length} active code reference(s) found.`;
      recommendation = `${expNote} ${prodNote} Remove code references and re-verify before cleanup.`;
    } else if (hasProdDep) {
      classification = 'PRODUCTION_DEPENDENCY';
      recommendation =
        'No local code references matched in Development scan, but Production still has this flag enabled/configured. NEVER mutate Production; keep flag until Production dependency is resolved.';
    } else if (dynamicReferences.length > 0) {
      classification = 'NEEDS_REVIEW';
      recommendation = `${dynamicReferences.length} unresolved dynamic Flagsmith SDK call(s) exist (${dynamicReferences[0].file}:${dynamicReferences[0].line}); static analysis cannot rule out dynamic usage of "${devFlag.feature}".`;
    } else {
      classification = 'CANDIDATE_CLEANUP';
      recommendation =
        'Zero code references in apps/, packages/, or scripts/, no active experiment, no unresolved dynamic calls, and no Production dependency. Safe candidate for Development archive after human approval.';
    }

    reports.push({
      flagName: devFlag.feature,
      classification,
      enabledInDev: devFlag.enabled,
      enabledInProd: prodFlag ? prodFlag.enabled : null,
      prodValue: prodFlag ? prodFlag.value : null,
      hasProdDependency: hasProdDep,
      experimentId: latestExp?.id ?? null,
      experimentStatus: latestExp?.status ?? null,
      referenceCount: refs.length,
      references: refs,
      safeToCleanupInDev: classification === 'CANDIDATE_CLEANUP',
      recommendation,
    });
  }

  for (const [flagName, refs] of referencesByFlag.entries()) {
    if (seen.has(flagName)) continue;
    const prodFlag = prodByName.get(flagName);
    reports.push({
      flagName,
      classification: 'NEEDS_REVIEW',
      enabledInDev: null,
      enabledInProd: prodFlag ? prodFlag.enabled : null,
      prodValue: prodFlag ? prodFlag.value : null,
      hasProdDependency: prodLookupOk ? hasProductionDependency(prodFlag) : null,
      experimentId: null,
      experimentStatus: null,
      referenceCount: refs.length,
      references: refs,
      safeToCleanupInDev: false,
      recommendation: devLookupOk
        ? `Referenced in code (${refs[0].file}:${refs[0].line}) but missing from Flagsmith Development environment.`
        : 'Development flag lookup failed; review code reference manually.',
    });
  }

  if (dynamicReferences.length > 0 && !reports.some((r) => r.classification === 'NEEDS_REVIEW')) {
    reports.push({
      flagName: '[dynamic_sdk_reference]',
      classification: 'NEEDS_REVIEW',
      enabledInDev: null,
      enabledInProd: null,
      prodValue: null,
      hasProdDependency: null,
      experimentId: null,
      experimentStatus: null,
      referenceCount: dynamicReferences.length,
      references: dynamicReferences.map((d) => ({
        flagName: d.expression,
        file: d.file,
        line: d.line,
        snippet: d.snippet,
        resolution: 'string_literal',
      })),
      safeToCleanupInDev: false,
      recommendation: `Detected ${dynamicReferences.length} dynamic Flagsmith SDK reference(s) (${dynamicReferences[0].method}(${dynamicReferences[0].expression}) at ${dynamicReferences[0].file}:${dynamicReferences[0].line}); manual audit required.`,
    });
  }

  return {
    scannedAt: new Date().toISOString(),
    scannedRoots: [...SCANNED_ROOTS],
    filesScanned,
    environmentStatus: {
      developmentLookupOk: devLookupOk,
      productionLookupOk: prodLookupOk,
      productionError,
    },
    dynamicReferences,
    limitations: [...SCANNER_LIMITATIONS],
    flags: reports,
  };
}
