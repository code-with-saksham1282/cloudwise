/**
 * Input validator for CloudWise workload estimate requests.
 * All bounds, array lengths, and allowed VM sizes are read from config.js.
 */

const config = require('../config');

const { minUsers, maxUsers, defaultVmSize } = config.validation;
const EXPECTED_TRAFFIC_HOURS = config.hoursInDay;
const ALLOWED_VM_SIZES = [defaultVmSize, ...Object.keys(config.iaas.vms)];

/**
 * Validate a workload JSON payload.
 * Returns { valid: true, data } on success, or { valid: false, errors } on failure.
 */
function validateWorkloadInput(input) {
  const errors = [];

  if (!input || typeof input !== 'object' || Array.isArray(input)) {
    return {
      valid: false,
      errors: ['Request body must be a JSON object.'],
    };
  }

  // users: integer within [minUsers, maxUsers]
  if (
    typeof input.users !== 'number' ||
    !Number.isInteger(input.users) ||
    input.users < minUsers ||
    input.users > maxUsers
  ) {
    errors.push(
      `users must be an integer between ${minUsers} and ${maxUsers}.`
    );
  }

  // traffic: array of exactly hoursInDay non-negative finite numbers
  let normalizedTraffic = null;
  if (!Array.isArray(input.traffic) || input.traffic.length !== EXPECTED_TRAFFIC_HOURS) {
    errors.push(
      `traffic must be an array of exactly ${EXPECTED_TRAFFIC_HOURS} non-negative numbers.`
    );
  } else {
    const invalidHours = [];
    normalizedTraffic = input.traffic.map((value, hour) => {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        invalidHours.push(hour);
        return null;
      }
      return value;
    });

    if (invalidHours.length > 0) {
      errors.push(
        `traffic entries must be non-negative finite numbers (invalid hour indices: ${invalidHours.join(', ')}).`
      );
    }
  }

  // storageGb: non-negative finite number
  if (
    typeof input.storageGb !== 'number' ||
    !Number.isFinite(input.storageGb) ||
    input.storageGb < 0
  ) {
    errors.push('storageGb must be a non-negative finite number.');
  }

  // dataOutGb: non-negative finite number
  if (
    typeof input.dataOutGb !== 'number' ||
    !Number.isFinite(input.dataOutGb) ||
    input.dataOutGb < 0
  ) {
    errors.push('dataOutGb must be a non-negative finite number.');
  }

  // needsOsControl: required boolean
  if (typeof input.needsOsControl !== 'boolean') {
    errors.push('needsOsControl must be a boolean.');
  }

  // mustStayOnCampus: required boolean
  if (typeof input.mustStayOnCampus !== 'boolean') {
    errors.push('mustStayOnCampus must be a boolean.');
  }

  // isSharedAcademic: optional boolean (defaults to false)
  const isSharedAcademic =
    input.isSharedAcademic === undefined ? false : input.isSharedAcademic;
  if (typeof isSharedAcademic !== 'boolean') {
    errors.push('isSharedAcademic must be a boolean when provided.');
  }

  // vmSize: optional enum (defaults to config defaultVmSize = "auto")
  const vmSize = input.vmSize === undefined ? defaultVmSize : input.vmSize;
  if (typeof vmSize !== 'string' || !ALLOWED_VM_SIZES.includes(vmSize)) {
    errors.push(`vmSize must be one of: ${ALLOWED_VM_SIZES.join(', ')}.`);
  }

  if (errors.length > 0) {
    return { valid: false, errors };
  }

  return {
    valid: true,
    data: {
      users: input.users,
      traffic: normalizedTraffic,
      storageGb: input.storageGb,
      dataOutGb: input.dataOutGb,
      needsOsControl: input.needsOsControl,
      mustStayOnCampus: input.mustStayOnCampus,
      isSharedAcademic,
      vmSize,
    },
  };
}

module.exports = { validateWorkloadInput };
