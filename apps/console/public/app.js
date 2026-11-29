import {
  classifyDoctorReport,
  computeOverviewMetrics,
  formatExperimentAllocation,
  formatOverviewHeroResult,
  formatProposalConfidence,
  getExperimentLifecycleNotice,
  getFlagPilotGateChecks,
  getOverviewPipelineSteps,
  getProposalRecommendationSummary,
  getProposalStatusPresentation,
  getScannerClassificationMeta,
  getSimulationControlState,
} from '/presenters.js';

const $ = (id) => document.getElementById(id);

function escapeHtml(val) {
  return String(val ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const PAGE_LABELS = {
  overview: 'Overview',
  experiments: 'Experiments',
  'release-agent': 'Release Agent',
  'release-history': 'Release History',
  diagnostics: 'Developer Tools / Health',
  'flag-scanner': 'Developer Tools / Flag Scanner',
  'audit-logs': 'Developer Tools / Audit',
  'agent-skill': 'Agent Skill',
};

const state = {
  status: null,
  lab: null,
  proposals: [],
  doctor: null,
  scan: null,
  audit: null,
  skill: null,
  lastEval: null,
  pendingModalProposalId: null,
};

function notify(message, type = 'info') {
  const region = $('toast-region');
  const el = document.createElement('div');
  el.className = `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`;
  el.textContent = message;
  region.appendChild(el);
  setTimeout(() => {
    el.remove();
  }, 4200);
}

async function api(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Content-Type': 'application/json' },
    ...options,
  });
  const data = await res.json();
  if (!res.ok || data.ok === false) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

function navigateTo(pageKey) {
  document.querySelectorAll('.nav-link').forEach((el) => el.classList.remove('active'));
  document.querySelectorAll('.page').forEach((el) => el.classList.remove('active'));
  const nav = document.querySelector(`.nav-link[data-page="${pageKey}"]`);
  if (nav) nav.classList.add('active');
  const page = $(`page-${pageKey}`);
  if (page) page.classList.add('active');
  $('topbar-page-name').textContent = PAGE_LABELS[pageKey] || 'Release Overview';
  $('sidebar').classList.remove('open');
  $('sidebar-backdrop').classList.remove('open');
}

/* ---------- Real-Data Visualizations ---------- */
function renderConversionChart(container, lab) {
  const metric = lab?.flagsmithResults?.payload?.metrics?.[0];
  const entries = metric?.variants
    ? Object.entries(metric.variants).filter(([k]) => k !== '')
    : [];

  if (entries.length === 0) {
    container.innerHTML = '<div class="empty-box">No Flagsmith warehouse conversion data available yet.</div>';
    return;
  }

  container.innerHTML = entries
    .map(([key, stats]) => {
      const pct = stats.n > 0 ? (stats.sum / stats.n) * 100 : 0;
      const color = key === 'express_one_click' ? 'var(--accent)' : '#64748B';
      return `
        <div class="chart-bar-row" title="${escapeHtml(key)}: ${stats.sum} conversions / ${stats.n} exposures (${pct.toFixed(1)}%)">
          <div class="chart-bar-head">
            <span><code>${escapeHtml(key)}</code></span>
            <span class="mono">${pct.toFixed(1)}% <span class="muted">(${stats.sum}/${stats.n})</span></span>
          </div>
          <div class="chart-track">
            <div class="chart-fill" style="width:${Math.min(100, pct).toFixed(1)}%;background:${color}"></div>
          </div>
        </div>
      `;
    })
    .join('');
}

function renderTrafficChart(container, lab) {
  const metric = lab?.flagsmithResults?.payload?.metrics?.[0];
  const ctrlN = metric?.variants?.control?.n ?? 0;
  const exprN = metric?.variants?.express_one_click?.n ?? 0;
  const whTotal = ctrlN + exprN;

  const realN = lab?.localMetrics?.realUser?.exposures ?? 0;
  const simN = lab?.localMetrics?.simulated?.exposures ?? 0;
  const sessionTotal = realN + simN;

  if (whTotal === 0 && sessionTotal === 0) {
    container.innerHTML = '<div class="empty-box">No exposure distribution data recorded yet.</div>';
    return;
  }

  const ctrlPct = whTotal > 0 ? (ctrlN / whTotal) * 100 : 0;
  const exprPct = whTotal > 0 ? (exprN / whTotal) * 100 : 0;
  const realPct = sessionTotal > 0 ? (realN / sessionTotal) * 100 : 0;
  const simPct = sessionTotal > 0 ? (simN / sessionTotal) * 100 : 0;

  container.innerHTML = `
    <div class="chart-bar-row" title="Flagsmith warehouse aggregate (real + simulated): control=${ctrlN}, express_one_click=${exprN}">
      <div class="chart-bar-head">
        <span>Warehouse Variant Split (Real + Sim Combined)</span>
        <span class="mono">control ${ctrlN} · express ${exprN}</span>
      </div>
      <div class="chart-track">
        <div class="chart-fill" style="width:${ctrlPct.toFixed(1)}%;background:#64748B"></div>
        <div class="chart-fill" style="width:${exprPct.toFixed(1)}%;background:var(--accent)"></div>
      </div>
    </div>
    <div class="chart-bar-row" title="Current server session split: real_user=${realN}, simulated=${simN}">
      <div class="chart-bar-head">
        <span>Session Attribution (This Console Run)</span>
        <span class="mono">real ${realN} · simulated ${simN}</span>
      </div>
      <div class="chart-track">
        <div class="chart-fill" style="width:${realPct.toFixed(1)}%;background:var(--success)"></div>
        <div class="chart-fill" style="width:${simPct.toFixed(1)}%;background:var(--warning)"></div>
      </div>
    </div>
  `;
}

function renderTimeseriesChart(container, lab) {
  const payload = lab?.flagsmithResults?.payload;
  const expPoints = payload?.exposures_timeseries?.points ?? [];
  const convPoints = payload?.metrics?.[0]?.conversions_timeseries?.points ?? [];

  if (expPoints.length === 0) {
    container.innerHTML = '<div class="empty-box">No timeseries buckets returned by Flagsmith yet.</div>';
    return;
  }

  const latestExp = expPoints[expPoints.length - 1];
  const latestConv = convPoints[convPoints.length - 1];
  const cExp = latestExp?.new_identities?.control ?? 0;
  const eExp = latestExp?.new_identities?.express_one_click ?? 0;
  const cConv = latestConv?.converted_identities?.control ?? 0;
  const eConv = latestConv?.converted_identities?.express_one_click ?? 0;
  const maxVal = Math.max(1, cExp, eExp, cConv, eConv);

  const svgWidth = 420;
  const svgHeight = 115;
  const bars = [
    { label: 'ctrl exp', val: cExp, color: '#64748B' },
    { label: 'ctrl conv', val: cConv, color: '#94A3B8' },
    { label: 'expr exp', val: eExp, color: '#6D8DFF' },
    { label: 'expr conv', val: eConv, color: '#34D399' },
  ];

  const colW = 76;
  const gap = 22;
  const startX = 24;
  const barsSvg = bars
    .map((b, i) => {
      const h = Math.max(4, Math.round((b.val / maxVal) * 68));
      const x = startX + i * (colW + gap);
      const y = 84 - h;
      return `
        <g>
          <title>${b.label}: ${b.val}</title>
          <rect x="${x}" y="${y}" width="${colW}" height="${h}" rx="4" fill="${b.color}" />
          <text x="${x + colW / 2}" y="${y - 5}" text-anchor="middle" fill="#F1F5F9" font-size="11" font-family="monospace">${b.val}</text>
          <text x="${x + colW / 2}" y="102" text-anchor="middle" fill="#94A3B8" font-size="10.5">${b.label}</text>
        </g>
      `;
    })
    .join('');

  container.innerHTML = `
    <svg viewBox="0 0 ${svgWidth} ${svgHeight}" style="width:100%;height:auto;display:block" role="img" aria-label="Exposure and conversion bar chart">
      <line x1="12" y1="84" x2="${svgWidth - 12}" y2="84" stroke="#27354D" stroke-width="1" />
      ${barsSvg}
    </svg>
    <div class="muted">Latest bucket (${escapeHtml(payload?.exposures_timeseries?.granularity ?? 'hour')}): ${escapeHtml(new Date(latestExp.bucket).toLocaleString())}</div>
  `;
}

function renderErrorChart(container, lab) {
  const realErr = lab?.localMetrics?.realUser?.errors ?? 0;
  const realExp = lab?.localMetrics?.realUser?.exposures ?? 0;
  const simErr = lab?.localMetrics?.simulated?.errors ?? 0;
  const simExp = lab?.localMetrics?.simulated?.exposures ?? 0;
  const realRate = realExp > 0 ? (realErr / realExp) * 100 : 0;
  const simRate = simExp > 0 ? (simErr / simExp) * 100 : 0;

  container.innerHTML = `
    <div class="chart-bar-row" title="Real user errors: ${realErr} / ${realExp}">
      <div class="chart-bar-head">
        <span>Real User Error Rate</span>
        <span class="mono">${realRate.toFixed(1)}% (${realErr}/${realExp})</span>
      </div>
      <div class="chart-track">
        <div class="chart-fill" style="width:${Math.min(100, realRate).toFixed(1)}%;background:var(--error)"></div>
      </div>
    </div>
    <div class="chart-bar-row" title="Simulated errors: ${simErr} / ${simExp}">
      <div class="chart-bar-head">
        <span>Simulated Error Rate</span>
        <span class="mono">${simRate.toFixed(1)}% (${simErr}/${simExp})</span>
      </div>
      <div class="chart-track">
        <div class="chart-fill" style="width:${Math.min(100, simRate).toFixed(1)}%;background:var(--error)"></div>
      </div>
    </div>
    <div class="muted">${lab?.regressionMode ? 'Error spike injection is currently ENABLED (simulated).' : 'Guardrail healthy: no simulated error spike active.'}</div>
  `;
}

function renderBayesian(container, lab) {
  const results = lab?.flagsmithResults;
  const metric = results?.payload?.metrics?.[0];
  if (!metric?.variants) {
    container.innerHTML = '<div class="empty-box">Bayesian statistics are not available yet. Click Refresh Bayesian Results.</div>';
    return;
  }

  const ctrl = metric.variants.control ?? { n: 0, sum: 0 };
  const expr = metric.variants.express_one_click ?? { n: 0, sum: 0 };
  const inf = metric.inference?.express_one_click;

  if (!inf) {
    container.innerHTML = `
      <div class="stat-grid-2">
        <div class="stat-box"><span>Control Sample</span><strong>${ctrl.sum}/${ctrl.n}</strong></div>
        <div class="stat-box"><span>Express Sample</span><strong>${expr.sum}/${expr.n}</strong></div>
      </div>
      <div class="muted">Inference unavailable until Flagsmith reaches its minimum per-variant sample threshold (~50+ exposures per variant).</div>
    `;
    return;
  }

  container.innerHTML = `
    <div class="stat-grid-2">
      <div class="stat-box"><span>Chance to Win</span><strong>${(inf.chance_to_win * 100).toFixed(1)}%</strong></div>
      <div class="stat-box"><span>Conversion Lift</span><strong>+${(inf.lift * 100).toFixed(1)}%</strong></div>
      <div class="stat-box"><span>95% Credible Int.</span><strong>[${(inf.ci_low * 100).toFixed(1)}%, ${(inf.ci_high * 100).toFixed(1)}%]</strong></div>
      <div class="stat-box"><span>Sample Size (N)</span><strong>${ctrl.n + expr.n}</strong></div>
    </div>
  `;
}

/* ---------- Page Renderers ---------- */
function renderStatus(statusData) {
  state.status = statusData;
  const ok = Boolean(statusData?.flagsmithHealth?.ok);
  const connHtml = ok
    ? '<span class="dot dot-success"></span><span>Flagsmith Connected</span>'
    : '<span class="dot dot-error"></span><span>Flagsmith Unreachable</span>';

  $('topbar-conn-chip').innerHTML = connHtml;
  $('sidebar-conn-indicator').innerHTML = connHtml;
  const projectId = statusData?.config?.projectId ?? '1';
  $('sidebar-project-scope').textContent = `Project #${projectId} · Release Guardian`;

  const hasGemini = Boolean(statusData?.config?.hasGeminiApiKey);
  $('topbar-ai-chip').innerHTML = hasGemini
    ? '<span class="dot dot-success"></span><span>AI: Gemini Active</span>'
    : '<span class="dot dot-warning"></span><span>AI: Deterministic Fallback</span>';

  $('pilot-flagsmith-status').innerHTML = ok
    ? '<span class="dot dot-success"></span> Connected'
    : '<span class="dot dot-error"></span> Unreachable';

  $('pilot-ai-status').innerHTML = hasGemini
    ? '<span class="dot dot-success"></span> Gemini API Active'
    : '<span class="dot dot-warning"></span> Not Set (Deterministic Fallback)';
}

function renderOverview() {
  const lab = state.lab;
  const m = computeOverviewMetrics(lab, state.proposals, state.scan);
  const pipeline = getOverviewPipelineSteps(lab, state.proposals, state.scan, state.status);

  $('ov-pipeline-strip').innerHTML = pipeline
    .map((step, idx) => {
      const dotClass =
        step.tone === 'success'
          ? 'dot-success'
          : step.tone === 'error'
            ? 'dot-error'
            : step.tone === 'warning'
              ? 'dot-warning'
              : step.tone === 'accent'
                ? 'dot-accent'
                : 'dot-muted';
      const arrowHtml = idx < pipeline.length - 1 ? '<span class="pipeline-arrow">→</span>' : '';
      const stepNum = `0${idx + 1}`;
      const stepTitle = step.step.replace(/^\d+\.\s*/, '');
      return `
        <div class="pipeline-step">
          <div class="pipeline-head">
            <span class="cell-label"><span class="pipeline-num">${stepNum}</span> ${escapeHtml(stepTitle)}</span>
            ${arrowHtml}
          </div>
          <div class="cell-value"><span class="dot ${dotClass}"></span> ${escapeHtml(step.statusText)}</div>
          <div class="muted pipeline-detail">${escapeHtml(step.detail)}</div>
        </div>
      `;
    })
    .join('');

  const hero = formatOverviewHeroResult(lab);
  $('ov-hero-eyebrow').textContent = hero.eyebrow;
  $('ov-hero-status-pill').textContent = hero.experimentStatus;
  $('ov-hero-status-pill').className = `pill ${hero.experimentStatus === 'RUNNING' ? 'pill-success' : 'pill-accent'}`;
  $('ov-hero-rate').textContent = hero.hasData ? `${hero.expressRatePct}%` : '—';
  if ($('ov-hero-expr-frac')) $('ov-hero-expr-frac').textContent = hero.hasData ? `(${hero.expressFraction})` : '';
  if ($('ov-hero-ctrl-rate')) $('ov-hero-ctrl-rate').textContent = hero.hasData ? `${hero.controlRatePct}%` : '—';
  if ($('ov-hero-ctrl-frac')) $('ov-hero-ctrl-frac').textContent = hero.hasData ? `(${hero.controlFraction})` : '';
  $('ov-hero-obs-pill').textContent = hero.observationLabel;
  $('ov-hero-combined').textContent = hero.combinedTrafficDisclosure;
  $('ov-bayesian-summary').textContent = hero.bayesianDisclosure;

  $('m-active-exps').textContent = m.activeExperimentCount;
  $('m-active-exps-sub').textContent = m.activeExperimentSub;
  $('m-sim-exposures').textContent = m.warehouseExposuresText;
  $('m-sim-exposures-sub').textContent = m.warehouseExposuresSub;
  $('m-sim-conversions').textContent = m.warehouseConversionsText;
  $('m-sim-conv-sub').textContent = m.warehouseConversionsSub;
  $('m-guardrail-summary').textContent = `${m.errorsText} err · ${m.pendingApprovalsText} pending`;
  $('m-guardrail-sub').textContent = `${m.flagsDetectedText} flag (${m.flagsDetectedSub})`;

  renderConversionChart($('ov-chart-conversion'), lab);
  renderActivityTimeline($('ov-activity-timeline'));
}

function renderActivityTimeline(container) {
  const items = [];
  if (state.lab?.experiment?.started_at) {
    items.push({
      tag: 'EXPERIMENT',
      tagClass: 'pill-accent',
      title: `${state.lab.experiment.name} (${state.lab.experiment.status})`,
      time: state.lab.experiment.started_at,
    });
  }
  for (const p of state.proposals || []) {
    const statusMeta = getProposalStatusPresentation(p);
    items.push({
      tag: 'FLAGPILOT',
      tagClass: statusMeta.pillClass,
      title: `${p.action} · ${statusMeta.label}`,
      time: p.decidedAt || p.createdAt,
    });
  }
  for (const w of state.audit?.webhooks || []) {
    items.push({
      tag: 'WEBHOOK',
      tagClass: 'pill-neutral',
      title: w.summary,
      time: w.receivedAt,
    });
  }

  items.sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
  const countEl = $('ov-activity-count');
  if (countEl) {
    countEl.textContent = `${items.length} event${items.length === 1 ? '' : 's'}`;
  }
  if (items.length === 0) {
    container.innerHTML = '<div class="empty-box">No recent events recorded yet. Analyze a release or send a sample webhook in Audit Logs.</div>';
    return;
  }

  container.innerHTML = items
    .slice(0, 8)
    .map(
      (it) => `
      <div class="timeline-item">
        <div>
          <span class="pill ${it.tagClass}">${escapeHtml(it.tag)}</span>
          <span style="margin-left:6px">${escapeHtml(it.title)}</span>
        </div>
        <span class="muted mono">${escapeHtml(new Date(it.time).toLocaleTimeString())}</span>
      </div>
    `,
    )
    .join('');
}

function renderExperimentLab(lab) {
  state.lab = lab;
  const exp = lab?.experiment;
  $('exp-name-val').textContent = exp ? `#${exp.id} · ${exp.name}` : 'None active';
  $('exp-hypothesis-subtitle').textContent = exp?.hypothesis
    ? `Experiment #${exp.id} Hypothesis: ${exp.hypothesis} (Success metric: checkout_completed · Development only)`
    : 'Evaluate checkout_experience across real customers and tagged synthetic sessions against Flagsmith local PostgreSQL warehouse.';
  $('exp-status-val').innerHTML = exp
    ? `<span class="dot ${exp.status === 'running' ? 'dot-success' : 'dot-muted'}"></span> ${escapeHtml(exp.status.toUpperCase())} · Development`
    : 'No experiment';

  const allocSummary = formatExperimentAllocation(lab);
  $('exp-alloc-val').textContent = exp?.started_at
    ? `${allocSummary} · ${new Date(exp.started_at).toLocaleTimeString()}`
    : allocSummary;

  const lifecycle = getExperimentLifecycleNotice(lab);
  const banner = $('exp-lifecycle-banner');
  banner.hidden = !lifecycle.visible;
  banner.className = `lifecycle-banner mt-12 ${lifecycle.tone === 'warning' ? 'tone-warning' : ''}`;
  $('exp-lifecycle-title').textContent = lifecycle.title;
  $('exp-lifecycle-detail').textContent = lifecycle.detail;
  $('btn-banner-fresh-experiment').hidden = !lifecycle.canStartClean || exp?.status === 'completed';
  // Show header Start Clean Experiment only when lifecycle allows and experiment is NOT completed
  const headerFresh = $('btn-fresh-experiment');
  if (headerFresh) {
    headerFresh.hidden = !(lifecycle.canStartClean && exp?.status !== 'completed');
  }

  $('real-exposures').textContent = lab.localMetrics.realUser.exposures;
  $('real-conversions').textContent = lab.localMetrics.realUser.conversions;
  $('real-errors').textContent = lab.localMetrics.realUser.errors;

  $('sim-exposures').textContent = lab.localMetrics.simulated.exposures;
  $('sim-conversions').textContent = lab.localMetrics.simulated.conversions;
  $('sim-errors').textContent = lab.localMetrics.simulated.errors;
  $('toggle-regression').checked = Boolean(lab.regressionMode);

  const simState = getSimulationControlState(lab);
  const simBtn = $('btn-simulate-40');
  const simNotice = $('sim-status-notice');
  if (simBtn) {
    simBtn.disabled = !simState.canSimulate;
    simBtn.title = simState.reason || 'Simulate 100 sessions against the active running Development experiment';
  }
  if ($('toggle-regression')) {
    $('toggle-regression').disabled = !simState.canSimulate;
  }
  if (simNotice) {
    simNotice.className = 'sim-status-notice';
    if (simState.reason) {
      simNotice.hidden = false;
      simNotice.textContent = simState.reason;
    } else {
      simNotice.hidden = true;
      simNotice.textContent = '';
    }
  }

  renderConversionChart($('chart-conversion'), lab);
  renderTrafficChart($('chart-traffic'), lab);
  renderBayesian($('bayesian-results'), lab);
  renderTimeseriesChart($('chart-timeseries'), lab);
  renderErrorChart($('chart-errors'), lab);

  const logCount = Array.isArray(lab.recentLogs) ? lab.recentLogs.length : 0;
  const toggleBtn = $('btn-toggle-event-log');
  if (toggleBtn) {
    const isExpanded = !$('event-log-wrap').hidden;
    toggleBtn.textContent = `${isExpanded ? 'Hide' : 'Show'} Stream (${logCount})`;
  }

  const tbody = $('event-log');
  if (!lab.recentLogs || lab.recentLogs.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-td">No events recorded in this console session yet.</td></tr>';
  } else {
    tbody.innerHTML = lab.recentLogs
      .map((item) => {
        const pill = item.trafficSource === 'real_user' ? 'pill-success' : 'pill-warning';
        const src = item.trafficSource === 'real_user' ? 'REAL' : 'SIM';
        const timeStr = new Date(item.timestamp).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
        return `
          <tr>
            <td><span class="pill ${pill}" title="${escapeHtml(item.trafficSource)}">${src}</span></td>
            <td class="mono identity-cell" title="${escapeHtml(item.userId)}">${escapeHtml(item.userId)}</td>
            <td class="mono">${escapeHtml(item.variant)}</td>
            <td>${escapeHtml(item.event)}</td>
            <td class="mono">${item.orderValue !== null ? `$${escapeHtml(item.orderValue)}` : '—'}</td>
            <td class="muted mono">${escapeHtml(timeStr)}</td>
          </tr>
        `;
      })
      .join('');
  }

  renderOverview();
  if (state.doctor) {
    renderDoctor(state.doctor);
  }
}

function renderCheckoutEvaluation(ev) {
  state.lastEval = ev;
  const stage = $('checkout-preview');
  stage.className = 'checkout-stage mt-12';

  if (ev.errorSimulated) {
    $('order-shipping').textContent = '$5.00';
    $('order-total-amount').textContent = '$79.00';
    stage.classList.add('is-error');
    stage.innerHTML = `
      <div class="label-row">
        <span class="pill pill-error">504 CHECKOUT TIMEOUT</span>
        <span class="muted mono">${escapeHtml(ev.variant)}</span>
      </div>
      <strong>Express Checkout Service Timeout</strong>
      <p class="muted">Simulated backend error for <code>${escapeHtml(ev.userId)}</code> (<code>${escapeHtml(ev.reason)}</code>).</p>
    `;
    return;
  }

  if (ev.variant === 'express_one_click' && ev.enabled) {
    $('order-shipping').textContent = '$5.00';
    $('order-total-amount').textContent = '$79.00';
    stage.classList.add('is-express');
    stage.innerHTML = `
      <div class="label-row">
        <span class="pill pill-accent">EXPRESS ONE CLICK</span>
        <span class="muted mono">${escapeHtml(ev.reason)}</span>
      </div>
      <strong>Streamlined Instant Checkout</strong>
      <p class="muted">Customer <code>${escapeHtml(ev.userId)}</code> · Experiment Enrolled: <strong>${escapeHtml(ev.inExperiment)}</strong></p>
      <div class="saved-payment-box">
        <span>Demo Card · Visa •••• 4242</span>
        <span class="muted">Default Shipping</span>
      </div>
      <button id="btn-complete-purchase" class="btn btn-primary" style="width:100%">Complete One-Click Purchase ($79.00)</button>
    `;
  } else {
    $('order-shipping').textContent = 'Free';
    $('order-total-amount').textContent = '$74.00';
    stage.innerHTML = `
      <div class="label-row">
        <span class="pill pill-neutral">CONTROL · STANDARD CHECKOUT</span>
        <span class="muted mono">${escapeHtml(ev.reason)}</span>
      </div>
      <strong>Conventional 3-Step Checkout</strong>
      <p class="muted">Customer <code>${escapeHtml(ev.userId)}</code> · Experiment Enrolled: <strong>${escapeHtml(ev.inExperiment)}</strong></p>
      <div class="checkout-steps">
        <div class="step-box">1. Shipping Details</div>
        <div class="step-box">2. Payment Method</div>
        <div class="step-box">3. Review Order</div>
      </div>
      <button id="btn-complete-purchase" class="btn btn-secondary" style="width:100%">Complete Standard Order ($74.00)</button>
    `;
  }

  $('btn-complete-purchase').addEventListener('click', async () => {
    const btn = $('btn-complete-purchase');
    btn.disabled = true;
    btn.textContent = 'Recording Flagsmith conversion…';
    try {
      const orderValue = ev.variant === 'express_one_click' ? 79 : 74;
      const res = await api('/api/experiment-lab/convert', {
        method: 'POST',
        body: JSON.stringify({ userId: ev.userId, variant: ev.variant, orderValue }),
      });
      renderExperimentLab(res.state);
      btn.textContent = 'Order Confirmed · Event Tracked';
      notify(`Conversion recorded in Flagsmith for ${ev.userId}`, 'success');
    } catch (err) {
      btn.disabled = false;
      btn.textContent = 'Retry Purchase';
      notify(err.message, 'error');
    }
  });
}

function renderProposals(proposals) {
  state.proposals = proposals || [];
  renderOverview();
  renderReleaseHistory();

  const container = $('pilot-proposals');
  if (!state.proposals.length) {
    container.innerHTML = '<div class="surface-card empty-box">Click <strong>Analyze Experiment</strong> to inspect Flagsmith warehouse results, CLI flag state, and error guardrails. No mutation executes without explicit human confirmation.</div>';
    return;
  }

  const sortedProposals = [...state.proposals].sort(
    (a, b) => new Date(b.decidedAt || b.createdAt).getTime() - new Date(a.decidedAt || a.createdAt).getTime(),
  );

  const renderSingleProposalCard = (p) => {
      const statusMeta = getProposalStatusPresentation(p);
      const actionPill =
        p.action === 'ROLLBACK_TO_CONTROL' || p.action === 'DISABLE_FLAG'
          ? 'pill-error'
          : p.action === 'ROLLOUT_WINNER'
            ? 'pill-accent'
            : 'pill-neutral';

      const ev = p.evidence || {};
      const ctrlRate = typeof ev.controlRate === 'number' ? `${(ev.controlRate * 100).toFixed(1)}%` : '0.0%';
      const exprRate = typeof ev.variantRate === 'number' ? `${(ev.variantRate * 100).toFixed(1)}%` : '0.0%';
      const bayesianText =
        ev.chanceToWin !== null && ev.chanceToWin !== undefined
          ? `${(ev.chanceToWin * 100).toFixed(1)}% (+${((ev.bayesianLift ?? 0) * 100).toFixed(1)}% lift)`
          : 'Unavailable';
      const errText = `${ev.localVariantErrors ?? 0} (${((ev.localErrorRate ?? 0) * 100).toFixed(1)}%)`;

      const rationaleHtml = (p.rationale || []).map((r) => `<li>${escapeHtml(r)}</li>`).join('');
      const commandsHtml = (p.plannedCommands || []).map((c) => `<div>${escapeHtml(c)}</div>`).join('');
      const reqMeta = p.plannedRequest
        ? `Target: ${p.plannedRequest.environmentName} (id=${p.plannedRequest.environmentId ?? 'n/a'}) · Payload: ${JSON.stringify(p.plannedRequest.body ?? {})}`
        : 'Read-only inspection only · No mutation planned';

      const gates = getFlagPilotGateChecks(p);
      const gatesHtml = gates
        .map(
          (g) => `
          <div class="gate-item ${g.passed ? 'gate-pass' : 'gate-fail'}">
            <div class="gate-top">
              <span>${escapeHtml(g.label)}</span>
              <span class="pill ${g.passed ? 'pill-success' : 'pill-warning'}">${g.passed ? 'PASS' : 'HOLD'}</span>
            </div>
            <div class="muted mono">${escapeHtml(g.detail)}</div>
          </div>
        `,
        )
        .join('');

      let footer = '';
      if (p.status === 'PENDING_APPROVAL' && p.requiresHumanApproval) {
        footer = `
          <div class="approval-bar">
            <div class="muted"><strong>Human Approval Required:</strong> Only <code>Development</code> can be modified. <code>Production</code> is permanently locked.</div>
            <div class="btn-group">
              <button class="btn btn-approve btn-sm" data-open-approve="${escapeHtml(p.id)}">Approve &amp; Execute</button>
              <button class="btn btn-danger btn-sm" data-reject="${escapeHtml(p.id)}">Reject</button>
            </div>
          </div>
        `;
      } else if (p.executionResult) {
        const postFlag = p.executionResult.postFlagState;
        const postEval = p.executionResult.postEvalState;
        footer = `
          <div class="approval-bar">
            <div class="muted"><strong>Executed:</strong> ${escapeHtml(p.executionResult.detail)}</div>
            <span class="pill pill-success">COMPLETED</span>
          </div>
          ${
            postFlag || postEval
              ? `
            <div class="proposal-body" style="padding-top:0">
              <div class="post-verify-box">
                <div class="sub-section-title" style="margin:0">Post-Execution Verification (Development)</div>
                ${postFlag ? `<div class="muted mono">flag get ${escapeHtml(postFlag.feature)}: enabled=${escapeHtml(postFlag.enabled)}, value=${escapeHtml(postFlag.value)}</div>` : ''}
                ${postEval ? `<div class="muted mono">eval stable_smoke_user_01: enabled=${escapeHtml(postEval.enabled)}, variant=${escapeHtml(postEval.variant ?? postEval.value)}, reason=${escapeHtml(postEval.reason ?? 'n/a')}</div>` : ''}
              </div>
            </div>
          `
              : ''
          }
        `;
      } else {
        footer = `
          <div class="approval-bar">
            <div class="muted">${escapeHtml(p.decisionNote || 'Read-only decision · No mutation controls enabled.')}</div>
          </div>
        `;
      }

      const confBadge = formatProposalConfidence(p);
      const sourceLabel = p.reasoningSource === 'gemini' ? 'Live Gemini API' : 'Deterministic Rules';
      const recCopy = getProposalRecommendationSummary(p);

      return `
        <article class="proposal-card">
          <div class="proposal-head">
            <div>
              <div class="label-row">
                <span class="pill ${actionPill}">${escapeHtml(p.action)}</span>
                <span class="pill ${p.reasoningSource === 'gemini' ? 'pill-accent' : 'pill-neutral'}">${escapeHtml(sourceLabel)}</span>
                <span class="muted mono">${escapeHtml(confBadge)}</span>
              </div>
              <h2 class="card-title">${escapeHtml(p.summary)}</h2>
            </div>
            <span class="pill ${statusMeta.pillClass}">${escapeHtml(statusMeta.label)}</span>
          </div>

          <div class="proposal-body">
            <section class="proposal-section">
              <div class="sub-section-title">1. Experiment Evidence</div>
              <div class="evidence-grid">
                <div class="evidence-cell"><span>Control Conv.</span><strong>${ctrlRate} (${ev.controlConversions ?? 0}/${ev.controlExposures ?? 0})</strong></div>
                <div class="evidence-cell"><span>Express Conv.</span><strong>${exprRate} (${ev.variantConversions ?? 0}/${ev.variantExposures ?? 0})</strong></div>
                <div class="evidence-cell"><span>Bayesian Win / Lift</span><strong>${bayesianText}</strong></div>
                <div class="evidence-cell"><span>Variant Errors</span><strong>${errText}</strong></div>
              </div>
              <ul class="doc-bullets mt-12">${rationaleHtml}</ul>
            </section>

            <section class="proposal-section">
              <div class="sub-section-title">2. Seven Safety Gates</div>
              <div class="gate-grid">${gatesHtml}</div>
            </section>

            <section class="proposal-section">
              <div class="sub-section-title">3. Recommendation &amp; Planned Action</div>
              <div class="recommendation-box">
                <span class="recommendation-eyebrow">Final Decision</span>
                <strong>${escapeHtml(recCopy.headline)}</strong>
                <div class="muted">${escapeHtml(recCopy.detail)}</div>
              </div>
              <div class="code-card mt-16">
                <div class="code-card-head">
                  <span class="mono">Planned Command Preview · ${escapeHtml(reqMeta)}</span>
                </div>
                <div class="code-block">${commandsHtml}</div>
              </div>
              <div class="muted mt-12">Rollback consideration: Reverting <code>checkout_experience</code> to <code>control</code> restores the baseline 3-step checkout immediately in Development.</div>
            </section>
          </div>

          ${footer}
        </article>
      `;
    };

  const primaryList = sortedProposals.filter((p, idx) => idx === 0 || (p.status === 'PENDING_APPROVAL' && p.requiresHumanApproval));
  const secondaryList = sortedProposals.filter((p) => !primaryList.includes(p));

  container.innerHTML =
    primaryList.map(renderSingleProposalCard).join('') +
    (secondaryList.length > 0
      ? `
      <details class="prior-evaluations">
        <summary class="details-summary">
          <span>Prior Release Agent Evaluations</span>
          <span class="muted mono">${secondaryList.length} archived run${secondaryList.length === 1 ? '' : 's'}</span>
        </summary>
        <div class="stack mt-12">
          ${secondaryList.map(renderSingleProposalCard).join('')}
        </div>
      </details>
    `
      : '');

  container.querySelectorAll('[data-open-approve]').forEach((btn) => {
    btn.addEventListener('click', () => openApprovalModal(btn.dataset.openApprove));
  });

  container.querySelectorAll('[data-reject]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      try {
        const res = await api(`/api/flag-pilot/proposals/${btn.dataset.reject}/reject`, {
          method: 'POST',
          body: JSON.stringify({ reason: 'Rejected by human reviewer in Release Agent' }),
        });
        renderProposals(res.proposals);
        const { feed } = await api('/api/devkit/audit-feed');
        renderAuditFeed(feed);
        notify('Proposal rejected. No Flagsmith changes executed.', 'info');
      } catch (err) {
        notify(err.message, 'error');
      }
    });
  });
}

function openApprovalModal(proposalId) {
  const proposal = state.proposals.find((p) => p.id === proposalId);
  if (!proposal) return;
  state.pendingModalProposalId = proposalId;
  $('modal-action').textContent = proposal.action;
  $('modal-env').textContent = proposal.environment;
  $('modal-feature').textContent = `${proposal.featureName} (#${proposal.evidence?.experimentId ?? 'n/a'})`;
  $('modal-reason').textContent = proposal.summary;
  $('modal-commands').innerHTML = (proposal.plannedCommands || [])
    .map((c) => `<div>${escapeHtml(c)}</div>`)
    .join('');
  $('approval-modal').hidden = false;
}

function closeApprovalModal() {
  state.pendingModalProposalId = null;
  $('approval-modal').hidden = true;
}

function renderReleaseHistory() {
  const tbody = $('release-history-body');
  const rows = (state.proposals || []).map((p) => {
    const decision =
      p.status === 'APPROVED_EXECUTED'
        ? { label: 'Approved', pillClass: 'pill-success' }
        : p.status === 'REJECTED'
          ? { label: 'Rejected', pillClass: 'pill-error' }
          : p.requiresHumanApproval
            ? { label: 'Pending Approval', pillClass: 'pill-warning' }
            : { label: 'Read-Only', pillClass: 'pill-neutral' };
    const exec = p.executionResult
      ? p.executionResult.detail
      : p.status === 'REJECTED'
        ? p.decisionNote || 'Rejected (not executed)'
        : p.requiresHumanApproval
          ? 'Awaiting explicit human approval'
          : 'No mutation permitted';
    const source = p.reasoningSource === 'gemini' ? 'Live Gemini API' : 'Deterministic';
    return {
      rec: p.action,
      decision,
      source,
      exec,
      target: `${p.environment} · ${p.featureName}`,
      ts: p.decidedAt || p.createdAt,
    };
  });

  if ($('hist-total-count')) $('hist-total-count').textContent = String(rows.length);
  if ($('hist-approved-count')) {
    $('hist-approved-count').textContent = String(rows.filter((r) => r.decision.label === 'Approved').length);
  }
  if ($('hist-held-count')) {
    $('hist-held-count').textContent = String(rows.filter((r) => r.decision.label !== 'Approved').length);
  }

  if (rows.length === 0) {
    tbody.innerHTML =
      '<tr><td colspan="6" class="empty-td">No FlagPilot release decisions recorded in this session yet. Click <strong>Analyze Experiment</strong> in Release Agent to populate history.</td></tr>';
    return;
  }

  rows.sort((a, b) => new Date(b.ts).getTime() - new Date(a.ts).getTime());
  tbody.innerHTML = rows
    .map(
      (r) => `
      <tr>
        <td class="mono">${escapeHtml(r.rec)}</td>
        <td><span class="pill ${r.decision.pillClass}">${escapeHtml(r.decision.label)}</span></td>
        <td class="mono">${escapeHtml(r.source)}</td>
        <td>${escapeHtml(r.exec)}</td>
        <td class="mono">${escapeHtml(r.target)}</td>
        <td class="muted mono">${escapeHtml(new Date(r.ts).toLocaleString())}</td>
      </tr>
    `,
    )
    .join('');
}

function renderDoctor(report) {
  state.doctor = report;
  const summary = classifyDoctorReport(report, state.lab);
  const pill = $('doctor-overall-pill');
  pill.textContent = summary.overallLabel;
  pill.className = `pill ${summary.overallPillClass}`;
  $('doctor-checked-at').textContent = `Last checked: ${new Date(report.checkedAt).toLocaleString()}`;
  const countEl = $('doctor-infra-count');
  if (countEl) {
    countEl.textContent = `${summary.infraPassCount}/${summary.infraTotalCount} passing`;
  }

  $('devkit-doctor-list').innerHTML = summary.infraChecks
    .map((c) => {
      const dot = c.status === 'pass' ? 'dot-success' : c.status === 'warn' ? 'dot-warning' : 'dot-error';
      const tag = c.status === 'pass' ? 'pill-success' : c.status === 'warn' ? 'pill-warning' : 'pill-error';
      return `
        <div class="diag-row">
          <div class="diag-left">
            <span class="dot ${dot}" style="margin-top:6px"></span>
            <div>
              <strong>${escapeHtml(c.label)}</strong>
              <div class="muted">${escapeHtml(c.detail)}</div>
            </div>
          </div>
          <span class="pill ${tag}">${escapeHtml(c.status.toUpperCase())}</span>
        </div>
      `;
    })
    .join('');

  const expBox = $('devkit-experiment-health');
  if (expBox) {
    if (!summary.experimentCheck) {
      expBox.innerHTML = '<div class="empty-box">No experiment readiness check reported.</div>';
    } else {
      const ec = summary.experimentCheck;
      const dot =
        ec.displayStatus === 'completed'
          ? 'dot-accent'
          : ec.status === 'pass'
            ? 'dot-success'
            : ec.status === 'warn'
              ? 'dot-warning'
              : 'dot-error';
      expBox.innerHTML = `
        <div class="diag-row">
          <div class="diag-left">
            <span class="dot ${dot}" style="margin-top:6px"></span>
            <div>
              <strong>${escapeHtml(ec.label)}</strong>
              <div class="muted">${escapeHtml(ec.detail)}</div>
              ${ec.note ? `<div class="muted mt-8">${escapeHtml(ec.note)}</div>` : ''}
            </div>
          </div>
          <span class="pill ${ec.pillClass}">${escapeHtml(ec.badgeLabel)}</span>
        </div>
      `;
    }
  }
}

function renderScan(scan) {
  state.scan = scan;
  renderOverview();

  $('scan-roots-val').textContent = Array.isArray(scan.scannedRoots) ? scan.scannedRoots.join(', ') : '—';
  $('scan-files-val').textContent = String(scan.filesScanned ?? 0);
  const prodOk = scan?.environmentStatus?.productionLookupOk;
  $('scan-prod-status-val').innerHTML = prodOk
    ? '<span class="dot dot-success"></span> Verified Read-Only'
    : `<span class="dot dot-error"></span> Lookup Failed (${escapeHtml(scan?.environmentStatus?.productionError ?? 'unknown')})`;
  $('scan-dynamic-val').textContent = String(scan?.dynamicReferences?.length ?? 0);

  const limList = $('scan-limitations-list');
  const limitations = Array.isArray(scan.limitations) ? scan.limitations : [];
  limList.innerHTML = limitations.length
    ? limitations.map((l) => `<li>${escapeHtml(l)}</li>`).join('')
    : '<li class="muted">No scanner limitations reported.</li>';

  const tbody = $('devkit-scan-table');
  if (!scan.flags || scan.flags.length === 0) {
    tbody.innerHTML = '<tr><td colspan="6" class="empty-td">No feature flags returned by Flagsmith CLI.</td></tr>';
    return;
  }

  tbody.innerHTML = scan.flags
    .map((f) => {
      const meta = getScannerClassificationMeta(f.classification);
      const refsText =
        f.references && f.references.length > 0
          ? `${f.referenceCount} ref(s): ${f.references.map((r) => `${r.file}:${r.line} (${r.resolution})`).join(', ')}`
          : '0 refs found';
      const expText = f.experimentId
        ? `#${f.experimentId} (${f.experimentStatus ?? 'unknown'})`
        : f.experimentStatus ?? 'none';
      const devStr = f.enabledInDev === null ? 'unknown' : `enabled=${String(f.enabledInDev)}`;
      const prodStr =
        f.hasProdDependency === null
          ? 'Prod: lookup failed'
          : f.hasProdDependency
            ? `Prod: DEPENDENT (enabled=${String(f.enabledInProd)}, value=${String(f.prodValue)})`
            : `Prod: off (enabled=${String(f.enabledInProd)})`;

      return `
        <tr>
          <td class="mono">${escapeHtml(f.flagName)}</td>
          <td>
            <span class="pill ${meta.pillClass}">${escapeHtml(meta.label)}</span>
          </td>
          <td class="mono">${escapeHtml(refsText)}</td>
          <td class="mono">${escapeHtml(expText)}</td>
          <td class="mono">Dev: ${escapeHtml(devStr)}<br/>${escapeHtml(prodStr)}</td>
          <td class="muted"><strong>${escapeHtml(meta.cleanupPolicy)}:</strong> ${escapeHtml(f.recommendation)}</td>
        </tr>
      `;
    })
    .join('');
}

function renderAuditFeed(feed) {
  state.audit = feed;
  renderOverview();
  renderReleaseHistory();

  const authPill = $('audit-auth-pill');
  const authStripVal = $('audit-auth-strip-val');
  const enforced = Boolean(feed?.webhookAuth?.configured);
  if (authPill && feed?.webhookAuth) {
    authPill.textContent = enforced ? 'HMAC-SHA256 Enforced' : 'Unauthenticated Dev Mode';
    authPill.className = `pill ${enforced ? 'pill-success' : 'pill-warning'}`;
  }
  if (authStripVal) {
    authStripVal.innerHTML = enforced
      ? '<span class="dot dot-success"></span> HMAC-SHA256 Enforced'
      : '<span class="dot dot-warning"></span> Local Dev Mode (No Secret Set)';
  }

  $('devkit-ssrf-note').textContent = feed.ssrfNote;
  const container = $('devkit-audit-feed');
  const items = [
    ...(feed.webhooks || []).map((w) => ({
      source: w.actor === 'human_reviewer' ? 'GOVERNANCE' : 'WEBHOOK',
      pill: w.actor === 'human_reviewer' ? 'pill-accent' : 'pill-success',
      env: w.environment || 'Development',
      actor: w.actor || 'flagsmith-webhook',
      target: w.rawType || w.eventType,
      desc: w.summary,
      time: w.receivedAt,
    })),
    ...(feed.flagsmithAuditLogs || []).map((a) => ({
      source: 'AUDIT API',
      pill: 'pill-neutral',
      env: a.environment?.name || 'Project',
      actor: a.author?.email || 'flagsmith',
      target: a.related_object_type || 'AUDIT',
      desc: a.log,
      time: a.created_date,
    })),
  ];

  if ($('audit-event-count')) {
    $('audit-event-count').textContent = String(items.length);
  }

  if (items.length === 0) {
    const authBadge = enforced
      ? '<span class="pill pill-success">HMAC-SHA256 Enforced</span>'
      : '<span class="pill pill-warning">Unauthenticated Local Development Mode</span>';
    const authDetail = enforced
      ? 'HMAC-SHA256 signature validation is active via DEVKIT_WEBHOOK_SECRET; unsigned payloads are rejected with HTTP 401.'
      : 'Webhook signature authentication is disabled in local development mode (DEVKIT_WEBHOOK_SECRET is unset). Configure DEVKIT_WEBHOOK_SECRET before exposing this receiver outside localhost.';
    container.innerHTML = `
      <div class="audit-empty-panel">
        <div class="audit-empty-head">
          <div>
            <strong>Audit Feed Idle · 0 Events Recorded</strong>
            <div class="muted mt-8">No synthetic events are fabricated here. Live entries populate automatically from two event sources:</div>
          </div>
          <button type="button" class="btn btn-secondary btn-sm" id="btn-empty-test-webhook">Send Sample Webhook</button>
        </div>

        <div class="audit-sources-grid">
          <div class="audit-source-cell">
            <div class="audit-source-head">
              <span class="cell-label">Source 01 · Flagsmith Webhooks</span>
              <span class="pill pill-neutral">LISTENING</span>
            </div>
            <div class="muted">Flag state and audit webhooks posted to <code>POST /api/devkit/webhooks/flagsmith</code>.</div>
          </div>
          <div class="audit-source-cell">
            <div class="audit-source-head">
              <span class="cell-label">Source 02 · FlagPilot Governance</span>
              <span class="pill pill-accent">ACTIVE LOGGER</span>
            </div>
            <div class="muted">Human approvals, rejections, and post-execution CLI verification events recorded during Development rollouts.</div>
          </div>
        </div>

        <div class="audit-auth-disclosure">
          ${authBadge}
          <span class="muted">${escapeHtml(authDetail)}</span>
        </div>
      </div>
    `;
    const inlineBtn = $('btn-empty-test-webhook');
    if (inlineBtn) {
      inlineBtn.addEventListener('click', () => $('btn-test-webhook')?.click());
    }
    return;
  }

  container.innerHTML = items
    .map(
      (it) => `
      <div class="timeline-item">
        <div>
          <div class="label-row">
            <span class="pill ${it.pill}">${escapeHtml(it.source)}</span>
            <strong>${escapeHtml(it.env)}</strong>
            <span class="muted mono">${escapeHtml(it.actor)} · ${escapeHtml(it.target)}</span>
          </div>
          <div>${escapeHtml(it.desc)}</div>
        </div>
        <span class="muted mono">${escapeHtml(new Date(it.time).toLocaleString())}</span>
      </div>
    `,
    )
    .join('');
}

function renderSkillInfo(skill) {
  state.skill = skill;
  $('skill-title-code').textContent = skill.name;
  $('skill-subtitle').textContent = skill.description;
  $('sk-name').textContent = skill.name;
  $('sk-version').textContent = `v${skill.version}`;
  $('sk-license').textContent = skill.license;
  $('sk-lines').textContent = `${skill.lineCount} lines`;
  $('sk-compat').textContent = skill.compatibility;

  $('skill-files-list').innerHTML = (skill.files || [])
    .map(
      (f) => `
      <div class="diag-row">
        <div>
          <code>skills/flagsmith-release-guardian/${escapeHtml(f.path)}</code>
          <div class="muted mt-8">${escapeHtml(f.role)}</div>
        </div>
        <span class="pill ${f.exists ? 'pill-success' : 'pill-error'}">${f.exists ? 'VERIFIED' : 'MISSING'}</span>
      </div>
    `,
    )
    .join('');
}

/* ---------- Data Loader & Interactions ---------- */
async function refreshAll() {
  const results = await Promise.allSettled([
    api('/api/status'),
    api('/api/experiment-lab/state'),
    api('/api/flag-pilot/proposals'),
    api('/api/devkit/doctor'),
    api('/api/devkit/scan'),
    api('/api/devkit/audit-feed'),
    api('/api/skill/info'),
  ]);

  if (results[0].status === 'fulfilled') renderStatus(results[0].value);
  if (results[1].status === 'fulfilled') renderExperimentLab(results[1].value.state);
  if (results[2].status === 'fulfilled') renderProposals(results[2].value.proposals);
  if (results[3].status === 'fulfilled') renderDoctor(results[3].value.report);
  if (results[4].status === 'fulfilled') renderScan(results[4].value.scan);
  if (results[5].status === 'fulfilled') renderAuditFeed(results[5].value.feed);
  if (results[6].status === 'fulfilled') renderSkillInfo(results[6].value.skill);
}

function wireEvents() {
  document.querySelectorAll('[data-page]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.page));
  });
  document.querySelectorAll('[data-nav]').forEach((btn) => {
    btn.addEventListener('click', () => navigateTo(btn.dataset.nav));
  });

  const closeDrawer = () => {
    $('sidebar').classList.remove('open');
    $('sidebar-backdrop').classList.remove('open');
  };

  $('btn-sidebar-toggle').addEventListener('click', (e) => {
    e.stopPropagation();
    const opening = !$('sidebar').classList.contains('open');
    $('sidebar').classList.toggle('open', opening);
    $('sidebar-backdrop').classList.toggle('open', opening);
  });
  $('sidebar-backdrop').addEventListener('click', closeDrawer);
  document.addEventListener('click', (e) => {
    const sidebar = $('sidebar');
    if (sidebar.classList.contains('open') && !sidebar.contains(e.target) && e.target !== $('btn-sidebar-toggle')) {
      closeDrawer();
    }
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') closeDrawer();
  });

  $('btn-global-refresh').addEventListener('click', async () => {
    await refreshAll();
    notify('Workspace refreshed', 'info');
  });

  $('btn-ov-analyze').addEventListener('click', async () => {
    navigateTo('release-agent');
    $('btn-pilot-analyze').click();
  });

  $('btn-random-user').addEventListener('click', () => {
    $('real-user-id').value = `customer_${Math.random().toString(36).slice(2, 7)}`;
  });

  $('btn-toggle-event-log').addEventListener('click', () => {
    const wrap = $('event-log-wrap');
    const btn = $('btn-toggle-event-log');
    const nextHidden = !wrap.hidden;
    wrap.hidden = nextHidden;
    btn.setAttribute('aria-expanded', String(!nextHidden));
    const count = Array.isArray(state.lab?.recentLogs) ? state.lab.recentLogs.length : 0;
    btn.textContent = `${nextHidden ? 'Show' : 'Hide'} Stream (${count})`;
  });

  $('btn-evaluate-user').addEventListener('click', async () => {
    const btn = $('btn-evaluate-user');
    const userId = $('real-user-id').value.trim();
    if (!userId) {
      notify('Enter a customer identifier first.', 'error');
      return;
    }
    btn.disabled = true;
    try {
      const { evaluation } = await api('/api/experiment-lab/evaluate', {
        method: 'POST',
        body: JSON.stringify({ userId }),
      });
      renderCheckoutEvaluation(evaluation);
      const { state: labState } = await api('/api/experiment-lab/state');
      renderExperimentLab(labState);
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  const handleRefreshResults = async (btn) => {
    btn.disabled = true;
    const orig = btn.textContent;
    btn.textContent = 'Computing…';
    try {
      const res = await api('/api/experiment-lab/refresh-results', { method: 'POST' });
      renderExperimentLab(res.state);
      notify('Bayesian results refreshed from Flagsmith.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = orig;
    }
  };

  $('btn-refresh-results').addEventListener('click', () => handleRefreshResults($('btn-refresh-results')));
  $('btn-sim-refresh').addEventListener('click', () => handleRefreshResults($('btn-sim-refresh')));

  $('btn-simulate-40').addEventListener('click', async () => {
    const btn = $('btn-simulate-40');
    const notice = $('sim-status-notice');
    btn.disabled = true;
    btn.textContent = 'Simulating 100 sessions…';
    try {
      const res = await api('/api/experiment-lab/simulate', {
        method: 'POST',
        body: JSON.stringify({ count: 100 }),
      });
      renderExperimentLab(res.state);
      notify('Simulated 100 sessions in Development.', 'success');
    } catch (err) {
      if (notice) {
        notice.hidden = false;
        notice.className = 'sim-status-notice tone-error';
        notice.textContent = err.message;
      }
      notify(err.message, 'error');
    } finally {
      btn.textContent = 'Simulate 100 Sessions';
      const simState = getSimulationControlState(state.lab);
      btn.disabled = !simState.canSimulate;
    }
  });

  $('toggle-regression').addEventListener('change', async (e) => {
    try {
      const res = await api('/api/experiment-lab/regression', {
        method: 'POST',
        body: JSON.stringify({ enabled: e.target.checked }),
      });
      renderExperimentLab(res.state);
      if (state.lastEval) {
        const { evaluation } = await api('/api/experiment-lab/evaluate', {
          method: 'POST',
          body: JSON.stringify({ userId: state.lastEval.userId }),
        });
        renderCheckoutEvaluation(evaluation);
      }
    } catch (err) {
      notify(err.message, 'error');
    }
  });

  const startCleanExperiment = async () => {
    const btns = [$('btn-fresh-experiment'), $('btn-banner-fresh-experiment')].filter(Boolean);
    btns.forEach((b) => {
      b.disabled = true;
      b.textContent = 'Starting…';
    });
    try {
      const res = await api('/api/experiment-lab/ensure-ready', {
        method: 'POST',
        body: JSON.stringify({ forceFresh: true }),
      });
      renderExperimentLab(res.state);
      notify('Started clean experiment in Development.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btns.forEach((b) => {
        b.disabled = false;
        b.textContent = 'Start Clean Experiment';
      });
    }
  };

  $('btn-fresh-experiment').addEventListener('click', startCleanExperiment);
  $('btn-banner-fresh-experiment').addEventListener('click', startCleanExperiment);

  $('btn-pilot-analyze').addEventListener('click', async () => {
    const btn = $('btn-pilot-analyze');
    btn.disabled = true;
    btn.textContent = 'Analyzing…';
    try {
      const res = await api('/api/flag-pilot/analyze', { method: 'POST' });
      renderProposals(res.proposals);
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Analyze Experiment';
    }
  });

  document.querySelectorAll('[data-copy-target]').forEach((btn) => {
    btn.addEventListener('click', async () => {
      const target = $(btn.dataset.copyTarget);
      if (!target) return;
      const lines = Array.from(target.children)
        .map((el) => el.textContent?.trimEnd() ?? '')
        .filter((line) => line.length > 0);
      const text = lines.length > 0 ? lines.join('\n') : target.textContent?.trim() ?? '';
      try {
        if (navigator.clipboard?.writeText) {
          await navigator.clipboard.writeText(text);
        } else {
          const ta = document.createElement('textarea');
          ta.value = text;
          ta.style.position = 'fixed';
          ta.style.opacity = '0';
          document.body.appendChild(ta);
          ta.select();
          document.execCommand('copy');
          ta.remove();
        }
        const prev = btn.textContent;
        btn.textContent = 'Copied';
        btn.classList.add('copied');
        setTimeout(() => {
          btn.textContent = prev || 'Copy';
          btn.classList.remove('copied');
        }, 1800);
      } catch {
        notify('Clipboard copy failed — copy directly from the command block.', 'error');
      }
    });
  });

  $('modal-close').addEventListener('click', closeApprovalModal);
  $('modal-cancel').addEventListener('click', closeApprovalModal);
  $('modal-confirm').addEventListener('click', async () => {
    const id = state.pendingModalProposalId;
    if (!id) return;
    const btn = $('modal-confirm');
    btn.disabled = true;
    btn.textContent = 'Executing in Development…';
    try {
      const res = await api(`/api/flag-pilot/proposals/${id}/approve`, {
        method: 'POST',
        body: JSON.stringify({ approvedByHuman: true, note: 'Approved via confirmation modal' }),
      });
      closeApprovalModal();
      renderProposals(res.proposals);
      await refreshAll();
      notify('Approved Development mutation executed.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
      btn.textContent = 'Confirm & Execute in Development';
    }
  });

  $('btn-history-refresh').addEventListener('click', async () => {
    await refreshAll();
    notify('Release history refreshed.', 'info');
  });

  $('btn-run-doctor').addEventListener('click', async () => {
    const btn = $('btn-run-doctor');
    btn.disabled = true;
    try {
      const { report } = await api('/api/devkit/doctor');
      renderDoctor(report);
      notify('Diagnostics completed.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-run-scan').addEventListener('click', async () => {
    const btn = $('btn-run-scan');
    btn.disabled = true;
    try {
      const { scan } = await api('/api/devkit/scan');
      renderScan(scan);
      notify('Flag scan completed.', 'success');
    } catch (err) {
      notify(err.message, 'error');
    } finally {
      btn.disabled = false;
    }
  });

  $('btn-refresh-audit').addEventListener('click', async () => {
    try {
      const { feed } = await api('/api/devkit/audit-feed');
      renderAuditFeed(feed);
    } catch (err) {
      notify(err.message, 'error');
    }
  });

  $('btn-test-webhook').addEventListener('click', async () => {
    try {
      const res = await api('/api/devkit/webhooks/flagsmith', {
        method: 'POST',
        body: JSON.stringify({
          event_type: 'AUDIT_LOG_CREATED',
          data: {
            log: 'Webhook sink verification check (Development)',
            environment: { name: 'Development' },
            related_object_type: 'FEATURE_STATE',
          },
        }),
      });
      const { feed } = await api('/api/devkit/audit-feed');
      renderAuditFeed(feed);
      notify(
        res.authenticated
          ? 'Authenticated sample webhook recorded.'
          : 'Sample webhook recorded (unauthenticated local dev mode).',
        'success',
      );
    } catch (err) {
      notify(
        err.message.includes('WEBHOOK_AUTH_FAILED')
          ? 'HTTP 401: DEVKIT_WEBHOOK_SECRET is configured, so unsigned browser sample webhooks are rejected.'
          : err.message,
        'error',
      );
    }
  });
}

wireEvents();
refreshAll();
