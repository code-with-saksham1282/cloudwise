/**
 * CloudWise — Single Source of Truth for all system parameters.
 * Every pricing, capacity, and sizing rule lives here so the backend
 * (and frontend via GET /api/config) stay 100% consistent.
 */

// Shared baseline constants reused across models below
const DAYS_IN_MONTH = 30;
const HOURS_IN_DAY = 24;
const HOURS_IN_MONTH = DAYS_IN_MONTH * HOURS_IN_DAY; // 720 (30 days × 24 hours)

// IaaS VM tiers (on-demand hourly rates and request capacities)
const IAAS_VMS = {
  small: {
    name: 'Small',
    vcpu: 2,
    ramGB: 4,
    hourlyRate: 4, // ₹4/hr
    capacityReqPerSec: 100,
  },
  medium: {
    name: 'Medium',
    vcpu: 4,
    ramGB: 8,
    hourlyRate: 8, // ₹8/hr
    capacityReqPerSec: 200,
  },
  large: {
    name: 'Large',
    vcpu: 8,
    ramGB: 16,
    hourlyRate: 16, // ₹16/hr
    capacityReqPerSec: 400,
  },
};

const config = {
  problemNumber: 2,
  currency: 'INR',
  currencySymbol: '₹',

  // Capacity planning and autoscaling defaults
  daysInMonth: DAYS_IN_MONTH, // 30 billing days per month
  hoursInDay: HOURS_IN_DAY, // 24 hourly buckets per day
  hoursInMonth: HOURS_IN_MONTH, // 30 days × 24 hours
  targetUtilisation: 0.70, // Keep utilisation at or below 70%
  minInstances: 1, // Always keep at least 1 running instance
  scaleUpDelayHours: 1, // Extra hours billed/lag when scaling up
  breakEvenMonths: 60, // 5-year cumulative cost comparison horizon

  // Input validation bounds
  validation: {
    minUsers: 1,
    maxUsers: 1000000,
    defaultVmSize: 'auto',
  },

  // Infrastructure as a Service (IaaS)
  iaas: {
    vms: IAAS_VMS,
    reserved: {
      discountRate: 0.40, // 40% off on-demand rate
      billedHours: HOURS_IN_MONTH, // Always charged for all 720 hours/month
    },
  },

  // Platform as a Service (PaaS)
  paas: {
    name: 'App Instance',
    hourlyRate: 6, // ₹6/hr per instance
    capacityReqPerSec: 150,
    scaleStep: 1, // Scales 1 instance at a time
  },

  // Software as a Service (SaaS)
  saas: {
    name: 'SaaS Subscription',
    monthlyRatePerUser: 150, // ₹150/user/month
    unlimitedCapacity: true,
    capacityReqPerSec: null, // No request-rate cap
  },

  // On-Premise Server (hardware equivalent to IaaS VM Large)
  onPremise: {
    equivalentVm: 'large',
    vcpu: IAAS_VMS.large.vcpu,
    ramGB: IAAS_VMS.large.ramGB,
    oneTimeCost: 240000, // ₹2,40,000 upfront hardware cost
    amortizationMonths: 36, // Amortized evenly over 36 months
    monthlyUpkeep: 3000, // ₹3,000/month maintenance & power
    capacityReqPerSec: IAAS_VMS.large.capacityReqPerSec, // 400 req/s
  },

  // Storage and network egress pricing
  storage: {
    ratePerGBMonth: 2, // ₹2 per GB-month
  },
  dataTransfer: {
    outRatePerGB: 5, // ₹5 per GB transferred out
  },
};

module.exports = config;
