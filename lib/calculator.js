/**
 * CloudWise Cost & Elasticity Calculator.
 * Every pricing rate, capacity, billing duration, utilisation target,
 * scaling delay, and forecast horizon is read strictly from config.js.
 */

const config = require('../config');

const FULL_CAPACITY_PCT = 100; // Mathematical definition of 100% utilisation
const TARGET_UTILISATION_PCT = Math.round(config.targetUtilisation * FULL_CAPACITY_PCT);

/**
 * Round a numeric value to 2 decimal places (symmetric for negative numbers).
 */
function round2(value) {
  const sign = value < 0 ? -1 : 1;
  return (sign * Math.round((Math.abs(value) + Number.EPSILON) * 100)) / 100;
}

/**
 * Format an hour index (0..23) as "HH:00" (e.g., 9 -> "09:00").
 */
function formatHourLabel(hour) {
  return `${String(hour).padStart(2, '0')}:00`;
}

/**
 * Compute required instances for a given RPS, per-instance capacity, and scale step.
 */
function computeInstancesNeeded(rps, capacityReqPerSec, scaleStep = 1) {
  const effectiveCapacity = capacityReqPerSec * config.targetUtilisation;
  const raw = Math.max(config.minInstances, Math.ceil(rps / effectiveCapacity));
  return Math.ceil(raw / scaleStep) * scaleStep;
}

/**
 * Simulate 24-hour elastic autoscaling with scale-up delay and immediate scale-down.
 * Returns hourly arrays, SLA breach details, waste %, and monthly ₹ saved vs fixed peak.
 */
function simulateElasticity(traffic, spec) {
  const { name, capacityReqPerSec, hourlyRate, scaleStep = 1 } = spec;
  const hours = traffic.length;
  const delay = config.scaleUpDelayHours;

  const instancesNeeded = traffic.map((rps) =>
    computeInstancesNeeded(rps, capacityReqPerSec, scaleStep)
  );

  // Start hour 0 at steady state so a flat workload produces zero false breaches.
  // readyQueue[h] stores newly booted instances that become active at hour h.
  const servingInstances = new Array(hours).fill(0);
  const readyQueue = new Array(hours).fill(0);
  servingInstances[0] = instancesNeeded[0];

  for (let h = 1; h < hours; h += 1) {
    const available = servingInstances[h - 1] + readyQueue[h];
    const needed = instancesNeeded[h];

    if (delay === 0) {
      servingInstances[h] = needed;
      continue;
    }

    if (needed <= available) {
      // Scale down immediately and cancel any still-booting orders no longer needed.
      servingInstances[h] = needed;
      for (let future = h + 1; future < hours; future += 1) {
        readyQueue[future] = 0;
      }
    } else {
      // Under-provisioned until newly ordered instances finish booting.
      servingInstances[h] = available;

      let stillBooting = 0;
      const readyHour = h + delay;
      for (let future = h + 1; future < Math.min(readyHour, hours); future += 1) {
        stillBooting += readyQueue[future];
      }

      const toOrder = Math.max(0, needed - (available + stillBooting));
      if (readyHour < hours && toOrder > 0) {
        readyQueue[readyHour] += toOrder;
      }
    }
  }

  // Record every hour where serving instances fall short of needed instances.
  const slaBreaches = [];
  for (let h = 0; h < hours; h += 1) {
    const needed = instancesNeeded[h];
    const serving = servingInstances[h];
    if (serving < needed) {
      const loadRatio = traffic[h] / (serving * capacityReqPerSec);
      const rawLoadPct = loadRatio * FULL_CAPACITY_PCT;
      const severity =
        rawLoadPct > FULL_CAPACITY_PCT
          ? `>${FULL_CAPACITY_PCT}% Hard Overload`
          : `>${TARGET_UTILISATION_PCT}% Target SLA Breach`;

      slaBreaches.push({
        hour: h,
        hourLabel: formatHourLabel(h),
        rps: traffic[h],
        needed,
        serving,
        actualLoadPct: round2(rawLoadPct),
        severity,
      });
    }
  }

  const peakInstances = Math.max(...instancesNeeded);
  const dailyFixedPeakInstanceHours = peakInstances * hours;
  const monthlyFixedPeakInstanceHours = dailyFixedPeakInstanceHours * config.daysInMonth;

  const dailyElasticInstanceHours = servingInstances.reduce((sum, count) => sum + count, 0);
  const monthlyElasticInstanceHours = dailyElasticInstanceHours * config.daysInMonth;

  const wastedInstanceHours = monthlyFixedPeakInstanceHours - monthlyElasticInstanceHours;
  const overProvisioningWastePct =
    monthlyFixedPeakInstanceHours > 0
      ? round2((wastedInstanceHours / monthlyFixedPeakInstanceHours) * FULL_CAPACITY_PCT)
      : 0;
  const monthlySavingsFromElastic = round2(wastedInstanceHours * hourlyRate);

  return {
    name,
    hourlyRate,
    capacityReqPerSec,
    instancesNeeded,
    servingInstances,
    peakInstances,
    slaBreaches,
    dailyFixedPeakInstanceHours,
    monthlyFixedPeakInstanceHours,
    dailyElasticInstanceHours,
    monthlyElasticInstanceHours,
    overProvisioningWastePct,
    monthlySavingsFromElastic,
  };
}

/**
 * Bonus 1: Search all Reserved base counts from 0..peakInstances to find
 * the cheapest combination of Reserved base + On-Demand burst instances.
 */
function optimizeMixedPlan(sim, vm, storageCost, transferCost, pureOnDemandTotal, pureReservedTotal) {
  const reservedHourlyRate = vm.hourlyRate * (1 - config.iaas.reserved.discountRate);
  const evaluatedPlans = [];
  let bestPlan = null;

  for (let reservedCount = 0; reservedCount <= sim.peakInstances; reservedCount += 1) {
    const reservedComputeRaw =
      reservedCount * config.iaas.reserved.billedHours * reservedHourlyRate;

    const dailyBurstInstanceHours = sim.servingInstances.reduce(
      (sum, serving) => sum + Math.max(0, serving - reservedCount),
      0
    );
    const monthlyBurstInstanceHours = dailyBurstInstanceHours * config.daysInMonth;
    const onDemandBurstComputeRaw = monthlyBurstInstanceHours * vm.hourlyRate;

    const compute = round2(reservedComputeRaw + onDemandBurstComputeRaw);
    const total = round2(compute + storageCost + transferCost);

    const candidate = {
      reservedCount,
      maxBurstInstances: sim.peakInstances - reservedCount,
      reservedCompute: round2(reservedComputeRaw),
      onDemandBurstCompute: round2(onDemandBurstComputeRaw),
      monthlyBurstInstanceHours,
      compute,
      storage: storageCost,
      transfer: transferCost,
      total,
    };

    evaluatedPlans.push(candidate);

    // On exact ties, keep the smaller reservedCount for lower commitment.
    if (!bestPlan || candidate.total < bestPlan.total) {
      bestPlan = candidate;
    }
  }

  return {
    vmSize: sim.vmSize,
    vmName: vm.name,
    bestPlan,
    pureOnDemandTotal,
    pureReservedTotal,
    savingsVsPureOnDemand: round2(pureOnDemandTotal - bestPlan.total),
    savingsVsPureReserved: round2(pureReservedTotal - bestPlan.total),
    evaluatedPlans,
  };
}

/**
 * Bonus 2: Compute cumulative 60-month On-Premise vs cheapest Cloud cost series
 * and locate the exact break-even month (if any).
 */
function computeBreakEvenSeries(onPremise, cloudOptions) {
  let cheapestCloud = cloudOptions[0];
  for (let i = 1; i < cloudOptions.length; i += 1) {
    if (cloudOptions[i].monthlyCost < cheapestCloud.monthlyCost) {
      cheapestCloud = cloudOptions[i];
    }
  }

  const horizon = config.breakEvenMonths;
  const series = [];
  let breakEvenMonth = null;

  for (let month = 1; month <= horizon; month += 1) {
    const onPremiseCumulative = round2(
      onPremise.upfrontCapex + month * onPremise.monthlyUpkeepTotal
    );
    const cloudCumulative = round2(month * cheapestCloud.monthlyCost);
    const difference = round2(onPremiseCumulative - cloudCumulative);

    if (breakEvenMonth === null && onPremiseCumulative <= cloudCumulative) {
      breakEvenMonth = month;
    }

    series.push({
      month,
      onPremiseCumulative,
      cloudCumulative,
      difference,
    });
  }

  const monthlyNetSavingsAfterCapex = cheapestCloud.monthlyCost - onPremise.monthlyUpkeepTotal;
  const theoreticalBreakEvenMonth =
    monthlyNetSavingsAfterCapex > 0
      ? Math.ceil(onPremise.upfrontCapex / monthlyNetSavingsAfterCapex)
      : null;

  let status;
  if (breakEvenMonth !== null) {
    status = `On-Premise breaks even at month ${breakEvenMonth}.`;
  } else if (theoreticalBreakEvenMonth !== null) {
    status = `Does not break even within ${horizon} months (would cross at month ${theoreticalBreakEvenMonth}).`;
  } else {
    status = `Never breaks even (cheapest cloud option is at or below On-Premise monthly upkeep).`;
  }

  return {
    horizonMonths: horizon,
    cheapestCloudOption: cheapestCloud,
    onPremiseUpfrontCapex: onPremise.upfrontCapex,
    onPremiseMonthlyUpkeep: onPremise.monthlyUpkeepTotal,
    breaksEven: breakEvenMonth !== null,
    breakEvenMonth,
    theoreticalBreakEvenMonth,
    status,
    series,
  };
}

/**
 * Rule-based Service Model (IaaS/PaaS/SaaS) and Deployment Model
 * (Public/Private/Hybrid/Community) recommendation engine.
 */
function buildRecommendation({ input, costComparison, mixedPlan, selectedIaasSim }) {
  const sym = config.currencySymbol;
  const serviceReasons = [];
  const deploymentReasons = [];

  // Determine the lowest achievable IaaS monthly total for fair model comparison
  const iaasCandidates = [
    { label: 'On-Demand IaaS', total: costComparison.iaasOnDemand.total },
    { label: 'Reserved IaaS', total: costComparison.iaasReserved.total },
    { label: 'Mixed IaaS', total: mixedPlan.bestPlan.total },
  ].sort((a, b) => a.total - b.total);
  const bestIaas = iaasCandidates[0];

  // --- Service Model ---
  let serviceModel;
  if (input.needsOsControl) {
    serviceModel = 'IaaS';
    serviceReasons.push(
      'OS-level control is required, so IaaS is necessary because PaaS and SaaS hide the underlying operating system.'
    );
  } else if (input.mustStayOnCampus) {
    serviceModel = 'IaaS';
    serviceReasons.push(
      'The workload must remain on campus, requiring self-managed virtualized or bare-metal infrastructure (IaaS-style control).'
    );
  } else {
    const modelTotals = [
      { model: 'SaaS', total: costComparison.saas.total },
      { model: 'PaaS', total: costComparison.paas.total },
      { model: 'IaaS', total: bestIaas.total },
    ].sort((a, b) => a.total - b.total);

    serviceModel = modelTotals[0].model;

    if (serviceModel === 'SaaS') {
      serviceReasons.push(
        `No OS control or campus restriction applies, and SaaS is cheapest at ${sym}${costComparison.saas.total}/month (vs PaaS ${sym}${costComparison.paas.total} and ${bestIaas.label} ${sym}${bestIaas.total}) because storage and data transfer are bundled with unlimited capacity.`
      );
    } else if (serviceModel === 'PaaS') {
      serviceReasons.push(
        `No OS control or campus restriction applies, and PaaS is cheapest at ${sym}${costComparison.paas.total}/month (vs ${bestIaas.label} ${sym}${bestIaas.total} and SaaS ${sym}${costComparison.saas.total}) while removing OS patching overhead.`
      );
    } else {
      serviceReasons.push(
        `Even without needing OS control, ${bestIaas.label} offers the lowest monthly cost at ${sym}${bestIaas.total}/month (vs PaaS ${sym}${costComparison.paas.total} and SaaS ${sym}${costComparison.saas.total}).`
      );
    }
  }

  // --- Deployment Model ---
  const hasSteadyAndBurst =
    mixedPlan.bestPlan.reservedCount > 0 && mixedPlan.bestPlan.maxBurstInstances > 0;
  let deploymentModel;

  if (input.isSharedAcademic) {
    deploymentModel = 'Community';
    deploymentReasons.push(
      'The workload is a shared academic initiative, which fits a Community cloud shared across partner institutions.'
    );
    if (input.mustStayOnCampus) {
      deploymentReasons.push(
        'Campus locality is also requested, so consortium-hosted institutional infrastructure satisfies both governance and sharing.'
      );
    }
  } else if (input.mustStayOnCampus) {
    deploymentModel = 'Private';
    deploymentReasons.push(
      'Data and compute must stay on campus for a single organization, requiring a Private deployment model.'
    );
  } else if (input.needsOsControl && hasSteadyAndBurst) {
    deploymentModel = 'Hybrid';
    deploymentReasons.push(
      `The workload requires OS control and combines a steady base (${mixedPlan.bestPlan.reservedCount} reserved instance(s)) with variable bursts (up to ${mixedPlan.bestPlan.maxBurstInstances} additional instance(s)), making a Hybrid deployment ideal (steady base on dedicated/reserved capacity, spikes on public cloud).`
    );
  } else {
    deploymentModel = 'Public';
    deploymentReasons.push(
      'There are no campus-residency or shared-academic constraints, so a Public cloud provides immediate elasticity without upfront hardware capex.'
    );
    if (selectedIaasSim.overProvisioningWastePct > 0) {
      deploymentReasons.push(
        `Traffic varies over 24 hours (${selectedIaasSim.overProvisioningWastePct}% fixed-peak waste), further favoring elastic Public cloud capacity.`
      );
    }
  }

  return {
    serviceModel,
    deploymentModel,
    serviceReasons,
    deploymentReasons,
    reasons: [...serviceReasons, ...deploymentReasons],
  };
}

/**
 * Main entry point: compute full CloudWise estimate for a validated workload input.
 */
function calculateEstimate(input) {
  const vmSizes = Object.keys(config.iaas.vms);
  const storageCost = round2(input.storageGb * config.storage.ratePerGBMonth);
  const transferCost = round2(input.dataOutGb * config.dataTransfer.outRatePerGB);

  // 1. Elasticity simulation for every IaaS VM size and PaaS
  const iaasSimulations = {};
  const iaasOnDemandBySize = {};

  for (const size of vmSizes) {
    const vm = config.iaas.vms[size];
    const sim = simulateElasticity(input.traffic, vm);
    sim.vmSize = size;
    iaasSimulations[size] = sim;

    const compute = round2(sim.monthlyElasticInstanceHours * vm.hourlyRate);
    iaasOnDemandBySize[size] = {
      vmSize: size,
      vmName: vm.name,
      compute,
      storage: storageCost,
      transfer: transferCost,
      total: round2(compute + storageCost + transferCost),
    };
  }

  const paasSimulation = simulateElasticity(input.traffic, config.paas);

  // 2. Select IaaS VM size (cheapest On-Demand when vmSize === "auto")
  let selectedVmSize = input.vmSize;
  if (selectedVmSize === config.validation.defaultVmSize) {
    selectedVmSize = vmSizes.reduce((cheapestSize, candidateSize) =>
      iaasOnDemandBySize[candidateSize].total < iaasOnDemandBySize[cheapestSize].total
        ? candidateSize
        : cheapestSize
    );
  }

  const selectedVm = config.iaas.vms[selectedVmSize];
  const selectedIaasSim = iaasSimulations[selectedVmSize];
  const iaasOnDemand = iaasOnDemandBySize[selectedVmSize];

  // Reserved IaaS: discounted rate charged for all billedHours × peakInstances
  const reservedHourlyRate =
    selectedVm.hourlyRate * (1 - config.iaas.reserved.discountRate);
  const iaasReservedCompute = round2(
    selectedIaasSim.peakInstances * config.iaas.reserved.billedHours * reservedHourlyRate
  );
  const iaasReserved = {
    vmSize: selectedVmSize,
    vmName: selectedVm.name,
    peakInstances: selectedIaasSim.peakInstances,
    billedHours: config.iaas.reserved.billedHours,
    discountRate: config.iaas.reserved.discountRate,
    compute: iaasReservedCompute,
    storage: storageCost,
    transfer: transferCost,
    total: round2(iaasReservedCompute + storageCost + transferCost),
  };

  // PaaS cost
  const paasCompute = round2(
    paasSimulation.monthlyElasticInstanceHours * config.paas.hourlyRate
  );
  const paas = {
    compute: paasCompute,
    storage: storageCost,
    transfer: transferCost,
    total: round2(paasCompute + storageCost + transferCost),
  };

  // SaaS cost (storage & data transfer bundled at ₹0)
  const saasCompute = round2(input.users * config.saas.monthlyRatePerUser);
  const saas = {
    compute: saasCompute,
    storage: 0,
    transfer: 0,
    total: saasCompute,
  };

  // On-Premise cost (servers needed for peak RPS at target utilisation)
  const peakRps = Math.max(...input.traffic);
  const serversNeeded = computeInstancesNeeded(
    peakRps,
    config.onPremise.capacityReqPerSec
  );
  const monthlyAmortizedCapexPerServer =
    config.onPremise.oneTimeCost / config.onPremise.amortizationMonths;
  const upfrontCapex = round2(serversNeeded * config.onPremise.oneTimeCost);
  const monthlyUpkeepTotal = round2(serversNeeded * config.onPremise.monthlyUpkeep);
  const onPremiseCompute = round2(
    serversNeeded * (monthlyAmortizedCapexPerServer + config.onPremise.monthlyUpkeep)
  );
  const onPremise = {
    serversNeeded,
    upfrontCapex,
    monthlyAmortizedCapex: round2(serversNeeded * monthlyAmortizedCapexPerServer),
    monthlyUpkeepTotal,
    compute: onPremiseCompute,
    storage: 0,
    transfer: 0,
    total: onPremiseCompute,
  };

  const costComparison = {
    selectedVmSize,
    autoSelected: input.vmSize === config.validation.defaultVmSize,
    iaasOnDemand,
    iaasReserved,
    paas,
    saas,
    onPremise,
    iaasOnDemandBySize,
  };

  // 3. Bonus 1: Mixed Plan Optimizer (Reserved base + On-Demand burst)
  const mixedPlan = optimizeMixedPlan(
    selectedIaasSim,
    selectedVm,
    storageCost,
    transferCost,
    iaasOnDemand.total,
    iaasReserved.total
  );

  // 4. Bonus 2: 60-Month Break-Even Series (On-Premise vs cheapest Cloud option)
  const breakEven = computeBreakEvenSeries(onPremise, [
    { key: 'iaasOnDemand', label: `On-Demand IaaS (${selectedVm.name})`, monthlyCost: iaasOnDemand.total },
    { key: 'iaasReserved', label: `Reserved IaaS (${selectedVm.name})`, monthlyCost: iaasReserved.total },
    { key: 'mixedIaas', label: `Mixed IaaS (${selectedVm.name})`, monthlyCost: mixedPlan.bestPlan.total },
    { key: 'paas', label: 'PaaS', monthlyCost: paas.total },
    { key: 'saas', label: 'SaaS', monthlyCost: saas.total },
  ]);

  // 5. Rule-based Recommendation Engine
  const recommendation = buildRecommendation({
    input,
    costComparison,
    mixedPlan,
    selectedIaasSim,
  });

  return {
    input,
    selectedVmSize,
    peakRps,
    simulations: {
      iaas: iaasSimulations,
      paas: paasSimulation,
    },
    costComparison,
    recommendation,
    mixedPlan,
    breakEven,
  };
}

module.exports = { calculateEstimate };
