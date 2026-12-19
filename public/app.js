'use strict';

(() => {
  const HOURS = 24;

  const SAMPLE_PROMPTS = {
    exam: 'College exam portal for 2000 students, heavy traffic from 9 AM to 5 PM peaking at 180 RPS, 250 GB storage, 120 GB monthly egress, must stay on campus',
    ecommerce:
      'E-commerce festive sale store for 5000 shoppers, evening peak reaching 320 RPS from 6 PM to 11 PM, 800 GB storage, 600 GB monthly egress, Docker containers',
    saas: '24/7 B2B SaaS startup portal for 120 users, steady traffic around 65 RPS, 100 GB storage, 80 GB monthly egress, no OS control needed',
    batch:
      'Nightly ML batch job for 40 engineers, heavy processing from 12 AM to 5 AM peaking at 240 RPS, 2 TB storage, 200 GB monthly egress, root access required',
  };

  const CURVE_PRESETS = {
    office: [
      15, 12, 10, 10, 12, 15,
      22, 45, 70, 120, 135, 150,
      145, 140, 135, 130, 120, 65,
      35, 25, 20, 18, 16, 15,
    ],
    exam: [
      12, 10, 10, 10, 10, 12,
      16, 25, 45, 130, 160, 180,
      160, 160, 180, 160, 130, 45,
      20, 14, 12, 12, 12, 12,
    ],
    evening: [
      30, 22, 18, 15, 15, 22,
      38, 55, 75, 90, 100, 108,
      115, 105, 98, 110, 135, 165,
      205, 240, 232, 195, 125, 68,
    ],
    steady: new Array(HOURS).fill(120),
  };

  const state = {
    config: null,
    traffic: [...CURVE_PRESETS.exam],
    currentEstimate: null,
    loadedScenarioId: null,
    simView: 'iaas',
    scenarios: [],
    selectedIds: new Set(),
    charts: {
      cost: null,
      elasticity: null,
      breakeven: null,
    },
  };

  const inrFormatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 2,
  });

  const inrCompactFormatter = new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0,
  });

  const intFormatter = new Intl.NumberFormat('en-IN');

  // ---------- DOM helpers ----------
  const $ = (id) => document.getElementById(id);

  function el(tag, attrs = {}, children = []) {
    const node = document.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) {
      if (key === 'className') node.className = value;
      else if (key === 'textContent') node.textContent = value;
      else if (key === 'checked') node.checked = Boolean(value);
      else if (key === 'disabled') node.disabled = Boolean(value);
      else if (key.startsWith('on') && typeof value === 'function') {
        node.addEventListener(key.slice(2).toLowerCase(), value);
      } else {
        node.setAttribute(key, String(value));
      }
    }
    for (const child of children) {
      if (child === null || child === undefined) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
    return node;
  }

  function formatINR(value) {
    if (!Number.isFinite(value)) return '—';
    return inrFormatter.format(value);
  }

  function formatCompactINR(value) {
    if (!Number.isFinite(value)) return '—';
    const abs = Math.abs(value);
    const sign = value < 0 ? '-' : '';
    if (abs >= 1_00_00_000) return `${sign}₹${(abs / 1_00_00_000).toFixed(1)}Cr`;
    if (abs >= 1_00_000) return `${sign}₹${(abs / 1_00_000).toFixed(1)}L`;
    if (abs >= 1_000) return `${sign}₹${(abs / 1_000).toFixed(0)}k`;
    return `${sign}${inrCompactFormatter.format(abs)}`;
  }

  function formatDeltaINR(value) {
    if (!Number.isFinite(value)) return '—';
    if (value === 0) return '₹0';
    return `${value > 0 ? '+' : ''}${formatINR(value)}`;
  }

  function formatHour(h) {
    return `${String(h).padStart(2, '0')}:00`;
  }

  function showToast(message, type = 'info') {
    const container = $('toast-container');
    const toast = el('div', { className: `toast ${type}`, textContent: message });
    container.appendChild(toast);
    setTimeout(() => {
      toast.style.opacity = '0';
      toast.style.transition = 'opacity 0.2s ease';
      setTimeout(() => toast.remove(), 220);
    }, 4200);
  }

  function setButtonLoading(btnId, spinnerId, loading) {
    const btn = $(btnId);
    const spinner = $(spinnerId);
    if (btn) btn.disabled = loading;
    if (spinner) spinner.classList.toggle('hidden', !loading);
  }

  async function apiJson(url, options = {}) {
    const response = await fetch(url, {
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {}),
      },
      ...options,
    });
    const data = await response.json().catch(() => ({}));
    return { ok: response.ok, status: response.status, data };
  }

  function extractErrorMessage(data, fallback) {
    if (Array.isArray(data.errors) && data.errors.length > 0) {
      return data.errors.join(' ');
    }
    if (typeof data.error === 'string' && data.error.trim()) {
      return data.error;
    }
    return fallback;
  }

  // ---------- Traffic Curve Editor ----------
  function buildTrafficEditor() {
    const spark = $('traffic-spark');
    const grid = $('hourly-grid');
    spark.replaceChildren();
    grid.replaceChildren();

    for (let h = 0; h < HOURS; h += 1) {
      const bar = el('div', {
        className: 'spark-bar',
        id: `spark-bar-${h}`,
        title: `${formatHour(h)}`,
      });
      spark.appendChild(bar);

      const numInput = el('input', {
        type: 'number',
        min: '0',
        step: 'any',
        id: `hour-num-${h}`,
        value: String(state.traffic[h]),
        'aria-label': `Traffic RPS at ${formatHour(h)}`,
      });

      const rangeInput = el('input', {
        type: 'range',
        min: '0',
        max: '400',
        step: '1',
        id: `hour-range-${h}`,
        value: String(Math.round(state.traffic[h])),
        'aria-label': `Traffic slider at ${formatHour(h)}`,
      });

      numInput.addEventListener('input', () => {
        const parsed = Number.parseFloat(numInput.value);
        const safe = Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
        state.traffic[h] = safe;
        if (safe > Number(rangeInput.max)) {
          syncSliderMax(Math.ceil(safe / 50) * 50);
        }
        rangeInput.value = String(Math.round(safe));
        refreshTrafficVisuals();
      });

      rangeInput.addEventListener('input', () => {
        const val = Number.parseFloat(rangeInput.value) || 0;
        state.traffic[h] = val;
        numInput.value = String(val);
        refreshTrafficVisuals();
      });

      grid.appendChild(
        el('div', { className: 'hour-cell' }, [
          el('label', { for: `hour-num-${h}`, textContent: formatHour(h) }),
          numInput,
          rangeInput,
        ])
      );
    }

    refreshTrafficVisuals();
  }

  function syncSliderMax(newMax) {
    const cap = Math.max(400, Math.ceil(newMax / 50) * 50);
    for (let h = 0; h < HOURS; h += 1) {
      const slider = $(`hour-range-${h}`);
      if (slider) slider.max = String(cap);
    }
  }

  function applyTrafficToInputs(trafficArray) {
    state.traffic = trafficArray.map((v) => {
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? Math.round(n * 100) / 100 : 0;
    });
    const maxVal = Math.max(...state.traffic, 400);
    syncSliderMax(maxVal);

    for (let h = 0; h < HOURS; h += 1) {
      const num = $(`hour-num-${h}`);
      const slider = $(`hour-range-${h}`);
      if (num) num.value = String(state.traffic[h]);
      if (slider) slider.value = String(Math.round(state.traffic[h]));
    }
    refreshTrafficVisuals();
  }

  function refreshTrafficVisuals() {
    const peak = Math.max(...state.traffic, 0);
    const avg = state.traffic.reduce((sum, v) => sum + v, 0) / HOURS;

    $('peak-rps-readout').textContent = peak.toFixed(peak % 1 === 0 ? 0 : 1);
    $('avg-rps-readout').textContent = avg.toFixed(1);

    const denom = Math.max(peak, 1);
    for (let h = 0; h < HOURS; h += 1) {
      const bar = $(`spark-bar-${h}`);
      if (!bar) continue;
      const pct = Math.max(4, Math.round((state.traffic[h] / denom) * 100));
      bar.style.height = `${pct}%`;
      bar.title = `${formatHour(h)}: ${state.traffic[h]} RPS`;
    }
  }

  // ---------- Form Read / Write ----------
  function readWorkloadForm() {
    return {
      name: $('scenario-name').value.trim(),
      notes: $('scenario-notes').value.trim(),
      input: {
        users: Number($('input-users').value),
        traffic: state.traffic.map((v) => Number(v)),
        storageGb: Number($('input-storage').value),
        dataOutGb: Number($('input-data-out').value),
        needsOsControl: $('toggle-os-control').checked,
        mustStayOnCampus: $('toggle-on-campus').checked,
        isSharedAcademic: $('toggle-shared-academic').checked,
        vmSize: $('input-vm-size').value,
      },
    };
  }

  function fillWorkloadForm({ name, notes, input }) {
    if (name !== undefined) $('scenario-name').value = name || '';
    if (notes !== undefined) $('scenario-notes').value = notes || '';
    $('input-users').value = String(input.users);
    $('input-storage').value = String(input.storageGb);
    $('input-data-out').value = String(input.dataOutGb);
    $('toggle-os-control').checked = Boolean(input.needsOsControl);
    $('toggle-on-campus').checked = Boolean(input.mustStayOnCampus);
    $('toggle-shared-academic').checked = Boolean(input.isSharedAcademic);
    $('input-vm-size').value = input.vmSize || 'auto';
    applyTrafficToInputs(input.traffic);
  }

  // ---------- Health & Config ----------
  async function loadHealth() {
    const dot = $('health-dot');
    const text = $('health-text');
    try {
      const { ok, data } = await apiJson('/health');
      if (!ok) throw new Error('Health check failed');
      dot.classList.add('ok');
      dot.classList.remove('error');
      text.textContent = `Roll: ${data.roll_no} · P${data.problem} · ${data.commit}`;
      $('footer-meta').textContent = `Problem #${data.problem} · Commit ${data.commit}`;
    } catch {
      dot.classList.add('error');
      dot.classList.remove('ok');
      text.textContent = 'Health check unreachable';
    }
  }

  async function loadConfig() {
    try {
      const { ok, data } = await apiJson('/api/config');
      if (!ok) return;
      state.config = data;

      const select = $('input-vm-size');
      const currentValue = select.value;
      const sym = data.currencySymbol || '₹';
      select.replaceChildren(
        el('option', {
          value: data.validation?.defaultVmSize || 'auto',
          textContent: 'Auto (Cheapest On-Demand)',
        })
      );

      for (const [size, vm] of Object.entries(data.iaas?.vms || {})) {
        select.appendChild(
          el('option', {
            value: size,
            textContent: `${vm.name} (${vm.vcpu} vCPU · ${vm.ramGB} GB · ${sym}${vm.hourlyRate}/hr)`,
          })
        );
      }
      select.value = currentValue || 'auto';
    } catch {
      // Non-fatal: static dropdown options remain active
    }
  }

  // ---------- Render Estimate (KPIs, Insights & Charts) ----------
  function getSixModels(estimate) {
    const c = estimate.costComparison;
    const mixed = estimate.mixedPlan.bestPlan;
    const vmLabel = c.iaasOnDemand.vmName;
    return [
      { key: 'iaasOnDemand', label: 'IaaS On-Demand', sub: vmLabel, ...c.iaasOnDemand },
      { key: 'iaasReserved', label: 'IaaS Reserved', sub: vmLabel, ...c.iaasReserved },
      { key: 'mixedIaas', label: 'Mixed IaaS', sub: `${mixed.reservedCount}R + ${mixed.maxBurstInstances}B`, ...mixed },
      { key: 'paas', label: 'PaaS', sub: 'App Instances', ...c.paas },
      { key: 'saas', label: 'SaaS', sub: 'Per User', ...c.saas },
      { key: 'onPremise', label: 'On-Premise', sub: `${c.onPremise.serversNeeded} Server(s)`, ...c.onPremise },
    ];
  }

  function renderEstimate(estimate) {
    state.currentEstimate = estimate;
    const models = getSixModels(estimate);
    const cheapest = models.reduce((best, item) => (item.total < best.total ? item : best), models[0]);
    const rec = estimate.recommendation;
    const sim = estimate.simulations.iaas[estimate.selectedVmSize];
    const mixed = estimate.mixedPlan;
    const be = estimate.breakEven;

    // KPI Cards
    $('kpi-service').textContent = rec.serviceModel;
    $('kpi-service-sub').textContent = `Peak ${estimate.peakRps} req/s`;

    $('kpi-deployment').textContent = rec.deploymentModel;
    $('kpi-deployment-sub').textContent =
      rec.deploymentModel === 'Private'
        ? 'Campus residency lock'
        : rec.deploymentModel === 'Community'
          ? 'Shared academic cloud'
          : rec.deploymentModel === 'Hybrid'
            ? 'Base + burst split'
            : 'Elastic cloud access';

    const vmName = estimate.costComparison.iaasOnDemand.vmName;
    $('kpi-vm').textContent = vmName;
    $('kpi-vm-sub').textContent = estimate.costComparison.autoSelected
      ? 'Auto-picked cheapest'
      : 'Manually selected';

    $('kpi-cheapest').textContent = formatINR(cheapest.total);
    if (cheapest.key === 'mixedIaas' && mixed.savingsVsPureOnDemand > 0) {
      $('kpi-cheapest-sub').textContent = `Mixed saves ${formatINR(mixed.savingsVsPureOnDemand)} vs On-Demand`;
    } else {
      $('kpi-cheapest-sub').textContent = cheapest.label;
    }

    if (be.breaksEven) {
      $('kpi-breakeven').textContent = `Month ${be.breakEvenMonth}`;
      $('kpi-breakeven-sub').textContent = `vs ${be.cheapestCloudOption.label}`;
    } else if (be.theoreticalBreakEvenMonth !== null) {
      $('kpi-breakeven').textContent = `>${be.horizonMonths} mo`;
      $('kpi-breakeven-sub').textContent = `Crosses at month ${be.theoreticalBreakEvenMonth}`;
    } else {
      $('kpi-breakeven').textContent = 'Never';
      $('kpi-breakeven-sub').textContent = 'Cloud ≤ monthly upkeep';
    }

    // Cheapest badge on cost chart
    const badge = $('cheapest-badge');
    badge.textContent = `Lowest: ${cheapest.label} · ${formatINR(cheapest.total)}/mo`;
    badge.classList.remove('hidden');

    // Rationale bullets
    const reasonList = $('reason-list');
    reasonList.replaceChildren();
    for (const reason of rec.reasons) {
      reasonList.appendChild(el('li', { textContent: reason }));
    }

    // Mixed plan summary
    $('mixed-summary').textContent = `${mixed.bestPlan.reservedCount} Reserved + up to ${mixed.bestPlan.maxBurstInstances} On-Demand (${formatINR(mixed.bestPlan.total)}/mo)`;
    $('mixed-savings').textContent = `Saves ${formatINR(mixed.savingsVsPureOnDemand)} vs On-Demand · ${formatINR(mixed.savingsVsPureReserved)} vs Reserved`;

    // Elasticity & SLA metrics
    $('waste-pct').textContent = `${sim.overProvisioningWastePct}%`;
    $('elastic-savings').textContent = formatINR(sim.monthlySavingsFromElastic);
    const breachCount = sim.slaBreaches.length;
    const breachEl = $('breach-count');
    breachEl.textContent = String(breachCount);
    breachEl.className = `mono ${breachCount > 0 ? 'text-amber' : 'text-emerald'}`;

    const breachDetails = $('breach-details');
    const breachBody = $('breach-tbody');
    breachBody.replaceChildren();
    if (breachCount > 0) {
      $('breach-details-summary').textContent = `View ${breachCount} SLA breach hour(s) on ${vmName} VM (1-hr scale-up lag)`;
      for (const b of sim.slaBreaches) {
        const isHard = b.severity.includes('Hard Overload');
        breachBody.appendChild(
          el('tr', {}, [
            el('td', { className: 'mono', textContent: b.hourLabel }),
            el('td', { className: 'mono', textContent: String(b.rps) }),
            el('td', { className: 'mono', textContent: String(b.needed) }),
            el('td', { className: 'mono', textContent: String(b.serving) }),
            el('td', { className: 'mono', textContent: `${b.actualLoadPct}%` }),
            el('td', {}, [
              el('span', {
                className: `badge ${isHard ? 'badge-rose' : 'badge-amber'}`,
                textContent: b.severity,
              }),
            ]),
          ])
        );
      }
      breachDetails.classList.remove('hidden');
    } else {
      breachDetails.classList.add('hidden');
    }

    $('breakeven-desc').textContent = be.status;

    renderCostChart(models, cheapest.key);
    renderElasticityChart(estimate);
    renderBreakEvenChart(estimate);
  }

  function showChartFallback(canvasId, fallbackId, text) {
    $(canvasId).classList.add('hidden');
    const fb = $(fallbackId);
    fb.textContent = text;
    fb.classList.remove('hidden');
  }

  function showChartCanvas(canvasId, fallbackId) {
    $(canvasId).classList.remove('hidden');
    $(fallbackId).classList.add('hidden');
  }

  function chartBaseGridColor() {
    return 'rgba(148, 163, 184, 0.12)';
  }

  function renderCostChart(models, cheapestKey) {
    if (!window.Chart) {
      showChartFallback(
        'chart-cost',
        'chart-cost-fallback',
        `Chart.js unavailable offline. Monthly totals: ${models.map((m) => `${m.label}: ${formatINR(m.total)}`).join(' · ')}`
      );
      return;
    }

    showChartCanvas('chart-cost', 'chart-cost-fallback');
    if (state.charts.cost) state.charts.cost.destroy();

    const palette = {
      iaasOnDemand: 'rgba(56, 189, 248, 0.78)',
      iaasReserved: 'rgba(99, 102, 241, 0.78)',
      mixedIaas: 'rgba(167, 139, 250, 0.82)',
      paas: 'rgba(14, 165, 233, 0.68)',
      saas: 'rgba(244, 114, 182, 0.75)',
      onPremise: 'rgba(251, 191, 36, 0.78)',
    };

    const bgColors = models.map((m) =>
      m.key === cheapestKey ? 'rgba(52, 211, 153, 0.9)' : palette[m.key]
    );
    const borderColors = models.map((m) =>
      m.key === cheapestKey ? '#34d399' : 'rgba(226, 232, 240, 0.25)'
    );

    const ctx = $('chart-cost').getContext('2d');
    state.charts.cost = new window.Chart(ctx, {
      type: 'bar',
      data: {
        labels: models.map((m) => [m.label, m.sub]),
        datasets: [
          {
            label: 'Monthly Cost (₹)',
            data: models.map((m) => m.total),
            backgroundColor: bgColors,
            borderColor: borderColors,
            borderWidth: 1.5,
            borderRadius: 8,
            maxBarThickness: 68,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        plugins: {
          legend: { display: false },
          tooltip: {
            backgroundColor: 'rgba(15, 23, 42, 0.96)',
            borderColor: 'rgba(148, 163, 184, 0.35)',
            borderWidth: 1,
            padding: 12,
            callbacks: {
              label(context) {
                const m = models[context.dataIndex];
                return [
                  `Total: ${formatINR(m.total)}`,
                  `Compute: ${formatINR(m.compute)}`,
                  `Storage: ${formatINR(m.storage)}`,
                  `Transfer: ${formatINR(m.transfer)}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: '#cbd5e1', font: { size: 11 } },
          },
          y: {
            beginAtZero: true,
            grid: { color: chartBaseGridColor() },
            ticks: {
              color: '#94a3b8',
              callback: (val) => formatCompactINR(Number(val)),
            },
          },
        },
      },
    });
  }

  function renderElasticityChart(estimate) {
    const sim =
      state.simView === 'paas'
        ? estimate.simulations.paas
        : estimate.simulations.iaas[estimate.selectedVmSize];
    const targetUtil = state.config?.targetUtilisation ?? 0.7;

    if (!window.Chart) {
      showChartFallback(
        'chart-elasticity',
        'chart-elasticity-fallback',
        `Chart.js unavailable offline. ${sim.name}: Peak ${sim.peakInstances} instance(s), ${sim.overProvisioningWastePct}% fixed-peak waste, ${sim.slaBreaches.length} SLA breach hour(s).`
      );
      return;
    }

    showChartCanvas('chart-elasticity', 'chart-elasticity-fallback');
    if (state.charts.elasticity) state.charts.elasticity.destroy();

    const labels = Array.from({ length: HOURS }, (_, h) => `${String(h).padStart(2, '0')}h`);
    const traffic = estimate.input.traffic;
    const safeCap = sim.servingInstances.map((n) =>
      Math.round(n * sim.capacityReqPerSec * targetUtil * 100) / 100
    );
    const hardCap = sim.servingInstances.map((n) => n * sim.capacityReqPerSec);
    const fixedPeakSafeCap = new Array(HOURS).fill(
      Math.round(sim.peakInstances * sim.capacityReqPerSec * targetUtil * 100) / 100
    );

    const ctx = $('chart-elasticity').getContext('2d');
    state.charts.elasticity = new window.Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: 'Traffic (RPS)',
            data: traffic,
            borderColor: '#38bdf8',
            backgroundColor: 'rgba(56, 189, 248, 0.18)',
            borderWidth: 2,
            fill: true,
            tension: 0.25,
            pointRadius: 2,
          },
          {
            label: `Elastic Target Cap (${Math.round(targetUtil * 100)}%)`,
            data: safeCap,
            borderColor: '#34d399',
            borderWidth: 2,
            stepped: 'middle',
            pointRadius: 0,
            fill: false,
          },
          {
            label: 'Hard Capacity (100%)',
            data: hardCap,
            borderColor: '#fbbf24',
            borderWidth: 1.5,
            borderDash: [5, 4],
            stepped: 'middle',
            pointRadius: 0,
            fill: false,
          },
          {
            label: `Fixed Peak Target Cap (${sim.peakInstances}x)`,
            data: fixedPeakSafeCap,
            borderColor: 'rgba(251, 113, 133, 0.85)',
            borderWidth: 1.5,
            borderDash: [3, 4],
            pointRadius: 0,
            fill: false,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            position: 'bottom',
            labels: { color: '#cbd5e1', boxWidth: 12, font: { size: 11 } },
          },
          tooltip: {
            backgroundColor: 'rgba(15, 23, 42, 0.96)',
            borderColor: 'rgba(148, 163, 184, 0.35)',
            borderWidth: 1,
            callbacks: {
              afterBody(items) {
                const h = items[0]?.dataIndex ?? 0;
                return [
                  `${sim.name} — Needed: ${sim.instancesNeeded[h]} · Serving: ${sim.servingInstances[h]}`,
                ];
              },
            },
          },
        },
        scales: {
          x: {
            grid: { color: 'rgba(148, 163, 184, 0.06)' },
            ticks: { color: '#94a3b8', maxTicksLimit: 12, font: { size: 10 } },
          },
          y: {
            beginAtZero: true,
            grid: { color: chartBaseGridColor() },
            ticks: { color: '#94a3b8', font: { size: 10 } },
          },
        },
      },
    });
  }

  function renderBreakEvenChart(estimate) {
    const be = estimate.breakEven;
    if (!window.Chart) {
      showChartFallback(
        'chart-breakeven',
        'chart-breakeven-fallback',
        `Chart.js unavailable offline. ${be.status}`
      );
      return;
    }

    showChartCanvas('chart-breakeven', 'chart-breakeven-fallback');
    if (state.charts.breakeven) state.charts.breakeven.destroy();

    const labels = be.series.map((p) => `M${p.month}`);
    const cloudData = be.series.map((p) => p.cloudCumulative);
    const onPremData = be.series.map((p) => p.onPremiseCumulative);

    const pointRadii = be.series.map((p) => (p.month === be.breakEvenMonth ? 6 : 0));

    const ctx = $('chart-breakeven').getContext('2d');
    state.charts.breakeven = new window.Chart(ctx, {
      type: 'line',
      data: {
        labels,
        datasets: [
          {
            label: `Cloud (${be.cheapestCloudOption.label})`,
            data: cloudData,
            borderColor: '#34d399',
            backgroundColor: 'rgba(52, 211, 153, 0.1)',
            borderWidth: 2.2,
            fill: true,
            pointRadius: pointRadii,
            pointBackgroundColor: '#34d399',
            pointHoverRadius: 4,
          },
          {
            label: 'On-Premise (CapEx + Upkeep)',
            data: onPremData,
            borderColor: '#fbbf24',
            backgroundColor: 'rgba(251, 191, 36, 0.06)',
            borderWidth: 2.2,
            fill: false,
            pointRadius: pointRadii,
            pointBackgroundColor: '#fbbf24',
            pointHoverRadius: 4,
          },
        ],
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        interaction: { mode: 'index', intersect: false },
        plugins: {
          legend: {
            position: 'bottom',
            labels: { color: '#cbd5e1', boxWidth: 12, font: { size: 11 } },
          },
          tooltip: {
            backgroundColor: 'rgba(15, 23, 42, 0.96)',
            borderColor: 'rgba(148, 163, 184, 0.35)',
            borderWidth: 1,
            callbacks: {
              label: (ctxItem) => `${ctxItem.dataset.label}: ${formatINR(ctxItem.parsed.y)}`,
            },
          },
        },
        scales: {
          x: {
            grid: { display: false },
            ticks: { color: '#94a3b8', maxTicksLimit: 12, font: { size: 10 } },
          },
          y: {
            beginAtZero: true,
            grid: { color: chartBaseGridColor() },
            ticks: {
              color: '#94a3b8',
              font: { size: 10 },
              callback: (val) => formatCompactINR(Number(val)),
            },
          },
        },
      },
    });
  }

  // ---------- API Actions ----------
  async function runEstimate({ silent = false } = {}) {
    const { input } = readWorkloadForm();
    setButtonLoading('btn-estimate', 'estimate-spinner', true);
    try {
      const { ok, data } = await apiJson('/api/estimate', {
        method: 'POST',
        body: JSON.stringify(input),
      });
      if (!ok) {
        showToast(extractErrorMessage(data, 'Could not calculate estimate.'), 'error');
        return false;
      }
      renderEstimate(data);
      if (!silent) showToast('Cost estimate & charts updated.', 'success');
      return true;
    } catch {
      showToast('Network error while calling /api/estimate.', 'error');
      return false;
    } finally {
      setButtonLoading('btn-estimate', 'estimate-spinner', false);
    }
  }

  async function runAiParse() {
    const description = $('ai-description').value.trim();
    if (description.length < 10) {
      showToast('Please enter at least 10 characters describing your workload.', 'error');
      return;
    }

    setButtonLoading('btn-parse-ai', 'parse-spinner', true);
    $('parse-btn-label').textContent = 'Parsing…';

    try {
      const { ok, data } = await apiJson('/api/parse-workload', {
        method: 'POST',
        body: JSON.stringify({ description }),
      });
      if (!ok) {
        showToast(extractErrorMessage(data, 'AI workload parsing failed.'), 'error');
        return;
      }

      const { workload, assumptions, parser, estimate } = data;
      const badge = $('parser-badge');
      badge.classList.remove('hidden', 'badge-emerald', 'badge-amber');
      if (parser === 'gemini') {
        badge.textContent = 'Gemini AI';
        badge.classList.add('badge-emerald');
      } else {
        badge.textContent = 'Fallback Parser';
        badge.classList.add('badge-amber');
      }

      const assumptionsBox = $('assumptions-box');
      const assumptionsList = $('assumptions-list');
      assumptionsList.replaceChildren();
      if (Array.isArray(assumptions) && assumptions.length > 0) {
        for (const item of assumptions) {
          assumptionsList.appendChild(el('li', { textContent: item }));
        }
        assumptionsBox.classList.remove('hidden');
      } else {
        assumptionsBox.classList.add('hidden');
      }

      const { name, ...inputFields } = workload;
      fillWorkloadForm({ name, notes: '', input: inputFields });
      state.loadedScenarioId = null;
      $('loaded-scenario-badge').classList.add('hidden');
      renderEstimate(estimate);
      showToast(
        `Workload parsed via ${parser === 'gemini' ? 'Gemini AI' : 'Fallback Parser'}.`,
        'success'
      );
    } catch {
      showToast('Network error while calling /api/parse-workload.', 'error');
    } finally {
      setButtonLoading('btn-parse-ai', 'parse-spinner', false);
      $('parse-btn-label').textContent = 'Parse with AI';
    }
  }

  async function saveScenario() {
    const payload = readWorkloadForm();
    setButtonLoading('btn-save', 'save-spinner', true);
    try {
      const { ok, status, data } = await apiJson('/api/scenarios', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      if (!ok) {
        if (status === 503 && data.code === 'DB_NOT_CONFIGURED') {
          showToast('MongoDB Atlas is not configured. Set MONGODB_URI to save scenarios.', 'info');
        } else {
          showToast(extractErrorMessage(data, 'Could not save scenario.'), 'error');
        }
        return;
      }

      renderEstimate(data.scenario.result);
      state.loadedScenarioId = data.scenarioId;
      const badge = $('loaded-scenario-badge');
      badge.textContent = data.scenarioId;
      badge.classList.remove('hidden');
      showToast(`Saved scenario ${data.scenarioId}!`, 'success');
      await loadScenarios();
    } catch {
      showToast('Network error while saving scenario.', 'error');
    } finally {
      setButtonLoading('btn-save', 'save-spinner', false);
    }
  }

  // ---------- Saved Scenarios & Compare ----------
  function updateCompareButtons() {
    const count = state.selectedIds.size;
    $('compare-count').textContent = String(count);
    $('btn-compare').disabled = count < 2;
    $('btn-clear-compare').disabled = count === 0;
  }

  function showScenariosNotice(text) {
    const notice = $('scenarios-notice');
    notice.textContent = text;
    notice.classList.remove('hidden');
  }

  function hideScenariosNotice() {
    $('scenarios-notice').classList.add('hidden');
  }

  async function loadScenarios() {
    const grid = $('scenarios-grid');
    try {
      const { ok, status, data } = await apiJson('/api/scenarios');
      if (!ok) {
        grid.replaceChildren();
        if (status === 503 && data.code === 'DB_NOT_CONFIGURED') {
          showScenariosNotice(
            'MongoDB Atlas persistence is disabled (MONGODB_URI is not configured). The AI parser, configurator, and all 3 charts work fully in-memory — set MONGODB_URI in .env or Vercel to save, load, and compare scenarios.'
          );
          return;
        }
        showScenariosNotice(extractErrorMessage(data, 'Failed to load saved scenarios.'));
        return;
      }

      state.scenarios = Array.isArray(data.scenarios) ? data.scenarios : [];
      // Remove stale checkbox selections that no longer exist
      const liveIds = new Set(state.scenarios.map((s) => s.scenarioId));
      for (const id of [...state.selectedIds]) {
        if (!liveIds.has(id)) state.selectedIds.delete(id);
      }
      updateCompareButtons();

      if (state.scenarios.length === 0) {
        grid.replaceChildren();
        showScenariosNotice(
          'No scenarios saved yet. Configure a workload above and click "Save Scenario" to persist your first analysis.'
        );
        return;
      }

      hideScenariosNotice();
      renderScenarioCards();
    } catch {
      grid.replaceChildren();
      showScenariosNotice('Network error while loading saved scenarios.');
    }
  }

  function renderScenarioCards() {
    const grid = $('scenarios-grid');
    grid.replaceChildren();

    for (const s of state.scenarios) {
      const costValues = Object.values(s.costs || {}).filter((v) => Number.isFinite(v));
      const minCost = costValues.length > 0 ? Math.min(...costValues) : null;
      const isSelected = state.selectedIds.has(s.scenarioId);

      const checkbox = el('input', {
        type: 'checkbox',
        checked: isSelected,
        'aria-label': `Select ${s.name} for comparison`,
      });

      const card = el('article', {
        className: `scenario-card${isSelected ? ' selected' : ''}`,
      });

      checkbox.addEventListener('change', () => {
        if (checkbox.checked) state.selectedIds.add(s.scenarioId);
        else state.selectedIds.delete(s.scenarioId);
        card.classList.toggle('selected', checkbox.checked);
        updateCompareButtons();
      });

      const createdStr = s.createdAt
        ? new Date(s.createdAt).toLocaleString('en-IN', { dateStyle: 'medium', timeStyle: 'short' })
        : '';

      card.appendChild(
        el('div', { className: 'scenario-card-top' }, [
          el('div', {}, [
            el('h3', { className: 'scenario-name', textContent: s.name || 'Untitled Scenario' }),
            el('span', { className: 'badge badge-muted mono', textContent: s.scenarioId }),
          ]),
          el('span', {
            className: 'badge badge-violet',
            textContent: `${s.serviceModel || '—'} · ${s.deploymentModel || '—'}`,
          }),
        ])
      );

      if (s.notes) {
        card.appendChild(el('p', { className: 'scenario-notes', textContent: s.notes }));
      }

      card.appendChild(
        el('div', { className: 'scenario-meta' }, [
          el('span', { textContent: `${intFormatter.format(s.users || 0)} users` }),
          el('span', { textContent: '·' }),
          el('span', { textContent: `${s.peakRps ?? '—'} peak RPS` }),
          el('span', { textContent: '·' }),
          el('span', { textContent: `VM: ${s.selectedVmSize || '—'}` }),
        ])
      );

      card.appendChild(
        el('div', { className: 'scenario-price mono' }, [
          document.createTextNode(minCost !== null ? `Lowest: ${formatINR(minCost)}/mo` : '—'),
          createdStr
            ? el('span', {
                className: 'kpi-sub',
                style: 'margin-left: 0.45rem; font-weight: 400;',
                textContent: createdStr,
              })
            : null,
        ])
      );

      card.appendChild(
        el('div', { className: 'scenario-actions' }, [
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            textContent: 'Load',
            onClick: () => loadScenarioIntoEditor(s.scenarioId),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-ghost btn-sm',
            textContent: 'Share',
            onClick: () => copyShareLink(s.scenarioId),
          }),
          el('button', {
            type: 'button',
            className: 'btn btn-danger btn-sm',
            textContent: 'Delete',
            onClick: () => deleteScenario(s.scenarioId, s.name),
          }),
          el('label', { className: 'compare-check' }, [
            checkbox,
            document.createTextNode('Compare'),
          ]),
        ])
      );

      grid.appendChild(card);
    }
  }

  async function loadScenarioIntoEditor(scenarioId, { scroll = true, scrollTarget = 'workload-form' } = {}) {
    if (!scenarioId || typeof scenarioId !== 'string' || !scenarioId.trim()) {
      showToast('Invalid scenario ID in share link.', 'error');
      return false;
    }

    const cleanId = scenarioId.trim();
    try {
      const { ok, status, data } = await apiJson(`/api/scenarios/${encodeURIComponent(cleanId)}`);
      if (!ok) {
        if (status === 503 && data.code === 'DB_NOT_CONFIGURED') {
          showToast('MongoDB Atlas is not configured.', 'info');
        } else {
          showToast(extractErrorMessage(data, `Scenario ${cleanId} not found.`), 'error');
        }
        return false;
      }

      fillWorkloadForm({ name: data.name, notes: data.notes, input: data.input });
      state.loadedScenarioId = data.scenarioId;
      const badge = $('loaded-scenario-badge');
      badge.textContent = data.scenarioId;
      badge.classList.remove('hidden');
      renderEstimate(data.result);
      showToast(`Loaded ${data.name} (${data.scenarioId}).`, 'success');
      if (scroll) {
        const targetEl = $(scrollTarget) || $('results-section');
        if (targetEl) targetEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }
      return true;
    } catch {
      showToast('Network error while loading scenario.', 'error');
      return false;
    }
  }

  function exportReportJson() {
    if (!state.currentEstimate) {
      showToast('Run an estimate before exporting a report.', 'info');
      return;
    }

    const { name, notes, input } = readWorkloadForm();
    const report = {
      exportedAt: new Date().toISOString(),
      scenarioId: state.loadedScenarioId || null,
      name: name || 'Untitled Scenario',
      notes: notes || '',
      input,
      estimate: state.currentEstimate,
    };

    const slug = (name || state.loadedScenarioId || 'report')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-|-$/g, '')
      .slice(0, 48) || 'report';

    const blob = new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = `cloudwise-${slug}.json`;
    document.body.appendChild(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    showToast(`Exported ${link.download}`, 'success');
  }

  async function copyShareLink(scenarioId) {
    const shareUrl = `${window.location.origin}/?scenario=${encodeURIComponent(scenarioId)}`;
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(shareUrl);
        showToast(`Copied share link: /?scenario=${scenarioId}`, 'success');
      } else {
        showToast(`Share URL: ${shareUrl}`, 'info');
      }
    } catch {
      showToast(`Share URL: ${shareUrl}`, 'info');
    }
  }

  async function deleteScenario(scenarioId, name) {
    if (!window.confirm(`Delete scenario "${name || scenarioId}" (${scenarioId})?`)) {
      return;
    }

    try {
      const { ok, data } = await apiJson(`/api/scenarios/${encodeURIComponent(scenarioId)}`, {
        method: 'DELETE',
      });
      if (!ok) {
        showToast(extractErrorMessage(data, 'Could not delete scenario.'), 'error');
        return;
      }

      if (state.loadedScenarioId === scenarioId) {
        state.loadedScenarioId = null;
        $('loaded-scenario-badge').classList.add('hidden');
      }
      state.selectedIds.delete(scenarioId);
      updateCompareButtons();
      if (state.selectedIds.size < 2) {
        $('compare-panel').classList.add('hidden');
      }
      showToast(`Deleted scenario ${scenarioId}.`, 'success');
      await loadScenarios();
    } catch {
      showToast('Network error while deleting scenario.', 'error');
    }
  }

  async function compareSelected() {
    const ids = [...state.selectedIds];
    if (ids.length < 2) return;

    try {
      if (ids.length === 2) {
        const qs = `a=${encodeURIComponent(ids[0])}&b=${encodeURIComponent(ids[1])}`;
        const { ok, data } = await apiJson(`/api/scenarios/compare?${qs}`);
        if (!ok) {
          showToast(extractErrorMessage(data, 'Comparison failed.'), 'error');
          return;
        }
        renderCompareTable([data.a, data.b], data.delta);
      } else {
        const results = await Promise.all(
          ids.map((id) => apiJson(`/api/scenarios/${encodeURIComponent(id)}`))
        );
        const failed = results.find((r) => !r.ok);
        if (failed) {
          showToast(extractErrorMessage(failed.data, 'Failed to fetch scenarios for comparison.'), 'error');
          return;
        }
        renderCompareTable(results.map((r) => r.data), null);
      }

      $('compare-panel').scrollIntoView({ behavior: 'smooth', block: 'nearest' });
    } catch {
      showToast('Network error while comparing scenarios.', 'error');
    }
  }

  function renderCompareTable(scenarios, deltaForPair) {
    const thead = $('compare-thead');
    const tbody = $('compare-tbody');
    thead.replaceChildren();
    tbody.replaceChildren();

    const headerCells = [el('th', { textContent: 'Metric' })];
    for (const s of scenarios) {
      headerCells.push(
        el('th', {}, [
          el('div', { textContent: s.name || s.scenarioId }),
          el('div', {
            className: 'mono',
            style: 'font-size: 0.7rem; font-weight: 400; color: #94a3b8; text-transform: none;',
            textContent: s.scenarioId,
          }),
        ])
      );
    }
    if (deltaForPair) {
      headerCells.push(el('th', { textContent: 'Delta (B − A)' }));
    }
    thead.appendChild(el('tr', {}, headerCells));

    const getWaste = (s) =>
      s.result?.simulations?.iaas?.[s.result?.selectedVmSize]?.overProvisioningWastePct ?? 0;

    const getBreakEvenLabel = (s) => {
      const be = s.result?.breakEven;
      if (!be) return '—';
      if (be.breaksEven) return `Month ${be.breakEvenMonth}`;
      return be.theoreticalBreakEvenMonth ? `>${be.horizonMonths} mo (M${be.theoreticalBreakEvenMonth})` : 'Never';
    };

    const metaRows = [
      { label: 'Service Model', values: scenarios.map((s) => s.result.recommendation.serviceModel), highlightDiff: true },
      { label: 'Deployment Model', values: scenarios.map((s) => s.result.recommendation.deploymentModel), highlightDiff: true },
      { label: 'Selected VM', values: scenarios.map((s) => s.result.costComparison.iaasOnDemand.vmName), highlightDiff: true },
      { label: 'Users', values: scenarios.map((s) => intFormatter.format(s.input.users)) },
      { label: 'Peak RPS', values: scenarios.map((s) => `${s.result.peakRps} req/s`) },
      {
        label: 'Over-Provisioning Waste %',
        values: scenarios.map((s) => `${getWaste(s)}%`),
        deltaText: deltaForPair ? `${deltaForPair.overProvisioningWastePct > 0 ? '+' : ''}${deltaForPair.overProvisioningWastePct}%` : null,
      },
      { label: 'On-Premise Break-Even', values: scenarios.map(getBreakEvenLabel) },
    ];

    for (const row of metaRows) {
      const distinct = new Set(row.values).size > 1;
      const tr = el('tr', {}, [el('td', { textContent: row.label })]);
      for (const val of row.values) {
        tr.appendChild(
          el('td', {
            className: row.highlightDiff && distinct ? 'cell-diff' : 'mono',
            textContent: val,
          })
        );
      }
      if (deltaForPair) {
        tr.appendChild(
          el('td', {
            className: 'mono',
            textContent: row.deltaText ?? (distinct ? 'Differs' : 'Same'),
          })
        );
      }
      tbody.appendChild(tr);
    }

    const costRows = [
      { label: 'IaaS On-Demand / mo', key: 'iaasOnDemand', get: (s) => s.result.costComparison.iaasOnDemand.total },
      { label: 'IaaS Reserved / mo', key: 'iaasReserved', get: (s) => s.result.costComparison.iaasReserved.total },
      { label: 'Mixed IaaS / mo', key: 'mixedPlan', get: (s) => s.result.mixedPlan.bestPlan.total },
      { label: 'PaaS / mo', key: 'paas', get: (s) => s.result.costComparison.paas.total },
      { label: 'SaaS / mo', key: 'saas', get: (s) => s.result.costComparison.saas.total },
      { label: 'On-Premise / mo', key: 'onPremise', get: (s) => s.result.costComparison.onPremise.total },
    ];

    for (const row of costRows) {
      const nums = scenarios.map(row.get);
      const minVal = Math.min(...nums);
      const tr = el('tr', {}, [el('td', { textContent: row.label })]);
      for (const val of nums) {
        tr.appendChild(
          el('td', {
            className: `mono${val === minVal ? ' cell-best' : ''}`,
            textContent: formatINR(val),
          })
        );
      }
      if (deltaForPair) {
        const d = deltaForPair[row.key];
        const cls = d < 0 ? 'text-emerald' : d > 0 ? 'text-amber' : '';
        tr.appendChild(
          el('td', { className: `mono ${cls}`, textContent: formatDeltaINR(d) })
        );
      }
      tbody.appendChild(tr);
    }

    $('compare-title').textContent = `Side-by-Side Comparison (${scenarios.length} Scenarios)`;
    $('compare-panel').classList.remove('hidden');
  }

  // ---------- Event Wiring ----------
  function wireEvents() {
    // AI textarea counter
    const descInput = $('ai-description');
    const counter = $('ai-char-counter');
    descInput.addEventListener('input', () => {
      counter.textContent = `${descInput.value.length} / 2000`;
    });

    // Sample prompt chips (fill + parse immediately)
    document.querySelectorAll('[data-sample]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const key = btn.getAttribute('data-sample');
        const prompt = SAMPLE_PROMPTS[key];
        if (!prompt) return;
        descInput.value = prompt;
        counter.textContent = `${prompt.length} / 2000`;
        runAiParse();
      });
    });

    $('btn-parse-ai').addEventListener('click', runAiParse);

    // Traffic presets
    document.querySelectorAll('[data-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const preset = CURVE_PRESETS[btn.getAttribute('data-preset')];
        if (!preset) return;
        applyTrafficToInputs(preset);
        runEstimate({ silent: true });
      });
    });

    // Form submit -> estimate
    $('workload-form').addEventListener('submit', (e) => {
      e.preventDefault();
      runEstimate();
    });

    // Save scenario & report export
    $('btn-save').addEventListener('click', saveScenario);
    $('btn-export-json').addEventListener('click', exportReportJson);
    $('btn-print-report').addEventListener('click', () => window.print());

    // Elasticity chart view toggle (IaaS VM vs PaaS)
    document.querySelectorAll('[data-sim-view]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.simView = btn.getAttribute('data-sim-view');
        document.querySelectorAll('[data-sim-view]').forEach((other) => {
          other.classList.toggle('active', other === btn);
        });
        if (state.currentEstimate) {
          renderElasticityChart(state.currentEstimate);
        }
      });
    });

    // Scenarios toolbar
    $('btn-refresh-scenarios').addEventListener('click', loadScenarios);
    $('btn-compare').addEventListener('click', compareSelected);
    $('btn-clear-compare').addEventListener('click', () => {
      state.selectedIds.clear();
      updateCompareButtons();
      renderScenarioCards();
      $('compare-panel').classList.add('hidden');
    });
    $('btn-close-compare').addEventListener('click', () => {
      $('compare-panel').classList.add('hidden');
    });
  }

  // ---------- Boot ----------
  function getSharedScenarioIdFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('scenario');
    if (fromQuery !== null) {
      return fromQuery.trim();
    }

    const pathMatch = window.location.pathname.match(/^\/scenario\/([^/]+)$/);
    if (pathMatch) {
      try {
        return decodeURIComponent(pathMatch[1]).trim();
      } catch {
        return '';
      }
    }

    return null;
  }

  async function init() {
    buildTrafficEditor();
    wireEvents();

    // Load default name matching initial exam spike curve
    $('scenario-name').value = 'College Exam Portal';
    await Promise.all([loadHealth(), loadConfig()]);

    const sharedId = getSharedScenarioIdFromUrl();
    if (sharedId !== null) {
      const loaded =
        sharedId.length > 0
          ? await loadScenarioIntoEditor(sharedId, {
              scroll: true,
              scrollTarget: 'results-section',
            })
          : (showToast('Invalid scenario ID in share link.', 'error'), false);
      if (!loaded) {
        await runEstimate({ silent: true });
      }
    } else {
      await runEstimate({ silent: true });
    }

    await loadScenarios();
  }

  document.addEventListener('DOMContentLoaded', init);
})();
