/**
 * Natural-language workload parser for CloudWise.
 * Primary mode: Gemini REST API via native fetch (when GEMINI_API_KEY is set).
 * Fallback mode: deterministic rule-based extractor and 24-hour curve synthesizer.
 * Every returned workload is strictly validated through lib/validator.js.
 */

const config = require('../config');
const { validateWorkloadInput } = require('./validator');

const DEFAULT_GEMINI_MODEL = 'gemini-4-hydrogen';
const GEMINI_TIMEOUT_MS = 8000;
const GB_PER_TB = 1024;
const HOURS_IN_DAY = config.hoursInDay;

// ---------- Shared helpers ----------

function parseNumericToken(raw, unit = '') {
  const cleaned = String(raw).replace(/,/g, '');
  const base = Number.parseFloat(cleaned);
  if (!Number.isFinite(base)) return null;

  const u = unit.toLowerCase();
  if (u === 'm') return base * 1_000_000;
  if (u === 'k') return base * 1_000;
  if (u === 'tb') return base * GB_PER_TB;
  return base;
}

function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

function stripName(workload) {
  const { name, ...rest } = workload;
  return rest;
}

function deriveShortName(description, patternLabel) {
  const lead = description
    .trim()
    .split(/[,.;\n]|(?:\b(?:for|with|peaking|peak|running|handling|serving|about|around)\b)/i)[0]
    .replace(/\s+/g, ' ')
    .trim();

  if (lead.length >= 4 && lead.length <= 48) {
    return lead
      .split(' ')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
  }

  return patternLabel;
}

function extractJsonText(rawText) {
  const trimmed = String(rawText || '').trim();
  const fenced = trimmed.match(/```(?:json)?\s*([\s\S]*?)```/i);
  return fenced ? fenced[1].trim() : trimmed;
}

function toHour24(hourNum, meridiem) {
  let h = Number.parseInt(hourNum, 10);
  if (!Number.isFinite(h)) return null;
  if (meridiem) {
    const m = meridiem.toLowerCase();
    if (m === 'am') {
      if (h === 12) h = 0;
    } else if (m === 'pm') {
      if (h < 12) h += 12;
    }
  }
  return h >= 0 && h <= 23 ? h : null;
}

function parseHourRange(text) {
  const match = text.match(
    /\b(?:from\s+)?(\d{1,2})(?::00)?\s*(am|pm)?\s*(?:to|-|–|until|till)\s*(\d{1,2})(?::00)?\s*(am|pm)\b/i
  );
  if (match) {
    const startMeridiem = match[2] || (match[4] && Number(match[1]) > Number(match[3]) ? 'am' : match[4]);
    const start = toHour24(match[1], startMeridiem);
    const end = toHour24(match[3], match[4]);
    if (start !== null && end !== null && start !== end) {
      return { start, end };
    }
  }

  const match24 = text.match(/\b(\d{1,2}):00\s*(?:to|-|–)\s*(\d{1,2}):00\b/i);
  if (match24) {
    const start = Number.parseInt(match24[1], 10);
    const end = Number.parseInt(match24[2], 10);
    if (start >= 0 && start <= 23 && end >= 0 && end <= 23 && start !== end) {
      return { start, end };
    }
  }

  return null;
}

function isHourInRange(hour, start, end) {
  if (start < end) {
    return hour >= start && hour < end;
  }
  // Wrap-around overnight range, e.g., 22 -> 06
  return hour >= start || hour < end;
}

// ---------- Fallback rule-based parser ----------

function extractUsers(text, assumptions) {
  const unitPattern =
    /\b(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?\s*(?:concurrent\s+|active\s+|monthly\s+|daily\s+)?(?:students?|users?|customers?|shoppers?|employees?|staff|faculty|learners?|visitors?|subscribers?|members?|people|accounts?|clients?)\b/i;
  const forPattern = /\bfor\s+(?:about\s+|around\s+|~\s*)?(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?\b/i;

  const match = text.match(unitPattern) || text.match(forPattern);
  if (match) {
    const rawVal = parseNumericToken(match[1], match[2] || '');
    if (rawVal !== null && rawVal > 0) {
      return Math.round(
        clamp(rawVal, config.validation.minUsers, config.validation.maxUsers)
      );
    }
  }

  const fallbackUsers = 500;
  assumptions.push(`User count was not specified; defaulted to ${fallbackUsers} users.`);
  return fallbackUsers;
}

function extractPeakRps(text, users, patternKey, assumptions) {
  const rpsBefore =
    /\b(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?\s*(?:rps|req(?:uests?)?\s*(?:\/|\s*per\s*)\s*s(?:ec(?:ond)?)?)\b/i;
  const peakAfter =
    /\b(?:peaking\s+at|peak(?:\s+traffic|\s+load)?\s*(?:of|:|at)?)\s*(\d[\d,]*(?:\.\d+)?)\s*([kKmM])?\b/i;

  const match = text.match(rpsBefore) || text.match(peakAfter);
  if (match) {
    const val = parseNumericToken(match[1], match[2] || '');
    if (val !== null && val >= 0) {
      return Math.round(val * 100) / 100;
    }
  }

  // Estimate RPS from user count and workload profile when not explicitly stated
  const ratioByPattern = {
    exam: 0.08,
    ecommerce: 0.05,
    campus: 0.04,
    batch: 0.06,
    steady: 0.03,
  };
  const ratio = ratioByPattern[patternKey] || 0.04;
  const estimated = Math.max(10, Math.round(users * ratio));
  assumptions.push(
    `Peak RPS was not specified; estimated ${estimated} req/s from ${users} users and workload profile.`
  );
  return estimated;
}

function extractStorageAndEgress(text, assumptions) {
  let storageGb = null;
  let dataOutGb = null;

  const storageAfter =
    /\b(\d[\d,]*(?:\.\d+)?)\s*(TB|GB)\s*(?:of\s+)?(?:storage|disk|ssd|database|db|files?|media|assets|backups?|archive)\b/i;
  const storageBefore =
    /\b(?:storage|disk|database|db|backups?)\s*(?:of|:|is|around|~)?\s*(\d[\d,]*(?:\.\d+)?)\s*(TB|GB)\b/i;

  const egressAfter =
    /\b(\d[\d,]*(?:\.\d+)?)\s*(TB|GB)\s*(?:(?:per\s+month|monthly|\/\s*mo(?:nth)?)\s+)?(?:egress|data\s*transfer|transfer|outbound|bandwidth|data\s*out|out)\b/i;
  const egressBefore =
    /\b(?:egress|data\s*transfer|transfer|outbound|bandwidth|data\s*out)\s*(?:of|:|is|around|~)?\s*(\d[\d,]*(?:\.\d+)?)\s*(TB|GB)\b/i;

  const sMatch = text.match(storageAfter) || text.match(storageBefore);
  if (sMatch) {
    storageGb = parseNumericToken(sMatch[1], sMatch[2]);
    if (sMatch[2].toLowerCase() === 'tb') {
      assumptions.push(`Converted TB storage value using 1 TB = ${GB_PER_TB} GB.`);
    }
  }

  const eMatch = text.match(egressAfter) || text.match(egressBefore);
  if (eMatch) {
    dataOutGb = parseNumericToken(eMatch[1], eMatch[2]);
    if (eMatch[2].toLowerCase() === 'tb') {
      assumptions.push(`Converted TB egress value using 1 TB = ${GB_PER_TB} GB.`);
    }
  }

  if (storageGb === null) {
    storageGb = 100;
    assumptions.push(`Storage was not specified; defaulted to ${storageGb} GB.`);
  }
  if (dataOutGb === null) {
    dataOutGb = 50;
    assumptions.push(`Monthly data egress was not specified; defaulted to ${dataOutGb} GB.`);
  }

  return {
    storageGb: Math.round(storageGb * 100) / 100,
    dataOutGb: Math.round(dataOutGb * 100) / 100,
  };
}

function detectFlags(text, assumptions) {
  const noOsControl =
    /\b(no os control|without os control|no root|fully managed|zero[- ]ops|serverless|managed saas|turnkey|don'?t need os)\b/i.test(
      text
    );
  const wantsOsControl =
    /\b(root|sudo|os[- ]level|os control|full control|custom kernel|kernel|docker|kubernetes|k8s|containers?|custom (?:vm|os|image|packages|binaries|drivers)|bare[- ]metal|vms?|virtual machines?|linux packages|ssh access|self[- ]managed)\b/i.test(
      text
    );
  const needsOsControl = !noOsControl && wantsOsControl;

  const noCampusConstraint =
    /\b(no campus|cloud[- ]only|public cloud only|can be on public cloud|no data residency)\b/i.test(
      text
    );
  const wantsOnCampus =
    /\b(on[- ]campus|stay on campus|within campus|on[- ]prem(?:ise|ises)?|local server|local data ?center|private cloud|private network|air[- ]gapped|hipaa|gdpr|rbi|ferpa|sovereign|data residency|in[- ]house|compliance|confidential|must stay local|cannot leave)\b/i.test(
      text
    );
  const mustStayOnCampus = !noCampusConstraint && wantsOnCampus;

  const isSharedAcademic =
    /\b(shared academic|inter[- ]?university|consortium|multi[- ]?college|partner (?:universities|colleges|institutions)|research (?:consortium|network|collaboration)|shared across (?:colleges|universities|departments|campuses))\b/i.test(
      text
    );

  const vmMatch = text.match(/\b(small|medium|large)\s+(?:vm|instance|server)\b/i);
  const vmSize = vmMatch ? vmMatch[1].toLowerCase() : config.validation.defaultVmSize;

  if (needsOsControl) {
    assumptions.push('Detected OS-control requirement from description keywords.');
  }
  if (mustStayOnCampus) {
    assumptions.push('Detected on-campus/compliance residency requirement from description.');
  }
  if (isSharedAcademic) {
    assumptions.push('Detected shared academic/consortium deployment hint.');
  }

  return { needsOsControl, mustStayOnCampus, isSharedAcademic, vmSize };
}

function detectPattern(text) {
  if (/\b(exam|quiz|test portal|result day|admissions?|registration spike|enrollment)\b/i.test(text)) {
    return { key: 'exam', label: 'Exam Spike Workload' };
  }
  if (/\b(batch|nightly|overnight|etl|cron|backup job|payroll|report generation|midnight)\b/i.test(text)) {
    return { key: 'batch', label: 'Night Batch Job' };
  }
  if (
    /\b(e-?commerce|shop|store|retail|marketplace|food delivery|streaming|video|gaming|social|flash sale|checkout|cart|orders?)\b/i.test(
      text
    )
  ) {
    return { key: 'ecommerce', label: 'E-Commerce Workload' };
  }
  if (
    /\b(campus|college|university|school|student|faculty|lms|classroom|office|employee|erp|hr portal|intranet|staff|workday|9\s*(?:am)?\s*(?:to|-)\s*5)\b/i.test(
      text
    )
  ) {
    return { key: 'campus', label: 'Campus / Office 9-5 Workload' };
  }
  if (/\b(24\/7|24x7|steady|constant|flat|uniform|iot|telemetry|sensor|heartbeat|always[- ]on)\b/i.test(text)) {
    return { key: 'steady', label: 'Steady 24/7 Workload' };
  }
  return { key: 'steady', label: 'General Cloud Workload' };
}

function synthesizeTraffic(patternKey, peakRps, hourRange, text, assumptions) {
  let weights;

  if (patternKey === 'exam') {
    const start = hourRange ? hourRange.start : 9;
    const end = hourRange ? hourRange.end : 17;
    weights = Array.from({ length: HOURS_IN_DAY }, (_, h) => {
      if (isHourInRange(h, start, end)) {
        // Sharp exam-session peak in the middle of the window
        if (h === start || h === (end - 1 + HOURS_IN_DAY) % HOURS_IN_DAY) return 0.72;
        return h === (start + 2) % HOURS_IN_DAY || h === (start + 5) % HOURS_IN_DAY ? 1.0 : 0.88;
      }
      if (h === (start - 1 + HOURS_IN_DAY) % HOURS_IN_DAY || h === end) return 0.25;
      return 0.06;
    });
    assumptions.push(
      `Synthesized 24-hour exam-spike traffic peaking during ${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00.`
    );
  } else if (patternKey === 'batch') {
    const start = hourRange ? hourRange.start : 0;
    const end = hourRange ? hourRange.end : 5;
    weights = Array.from({ length: HOURS_IN_DAY }, (_, h) => {
      if (isHourInRange(h, start, end)) return 0.92;
      if (h === (start - 1 + HOURS_IN_DAY) % HOURS_IN_DAY || h === end) return 0.45;
      return 0.08;
    });
    weights[start] = 1.0;
    assumptions.push(
      `Synthesized 24-hour night-batch traffic concentrated in ${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00.`
    );
  } else if (patternKey === 'ecommerce') {
    // Classic consumer curve: quiet night, moderate day, strong evening peak (18:00–22:00)
    weights = [
      0.16, 0.12, 0.09, 0.08, 0.08, 0.12,
      0.20, 0.30, 0.40, 0.48, 0.52, 0.55,
      0.58, 0.54, 0.50, 0.55, 0.65, 0.78,
      0.92, 1.00, 0.98, 0.85, 0.55, 0.30,
    ];
    if (hourRange) {
      weights = weights.map((w, h) => (isHourInRange(h, hourRange.start, hourRange.end) ? Math.max(w, 0.85) : w));
    }
    assumptions.push('Synthesized 24-hour e-commerce curve with an evening peak (18:00–22:00).');
  } else if (patternKey === 'campus') {
    const start = hourRange ? hourRange.start : 9;
    const end = hourRange ? hourRange.end : 17;
    weights = Array.from({ length: HOURS_IN_DAY }, (_, h) => {
      if (isHourInRange(h, start, end)) {
        return h === (start + 2) % HOURS_IN_DAY || h === (start + 3) % HOURS_IN_DAY ? 1.0 : 0.82;
      }
      if (h === (start - 1 + HOURS_IN_DAY) % HOURS_IN_DAY || h === end) return 0.30;
      return 0.08;
    });
    assumptions.push(
      `Synthesized 24-hour campus/office traffic concentrated in ${String(start).padStart(2, '0')}:00–${String(end).padStart(2, '0')}:00.`
    );
  } else {
    const strictlyFlat = /\b(flat|constant|uniform)\b/i.test(text);
    weights = strictlyFlat
      ? new Array(HOURS_IN_DAY).fill(1.0)
      : [
          0.85, 0.85, 0.82, 0.80, 0.82, 0.85,
          0.90, 0.95, 0.98, 1.00, 1.00, 0.98,
          0.95, 0.95, 0.98, 1.00, 0.98, 0.95,
          0.92, 0.90, 0.88, 0.88, 0.86, 0.85,
        ];
    assumptions.push('Synthesized steady 24/7 traffic curve.');
  }

  // Scale weights and guarantee peak matches peakRps exactly
  const maxWeight = Math.max(...weights);
  return weights.map((w) => Math.round((w / maxWeight) * peakRps * 100) / 100);
}

function parseWithFallback(description, extraAssumptions = []) {
  const text = description.trim();
  const assumptions = [...extraAssumptions];
  const pattern = detectPattern(text);
  const hourRange = parseHourRange(text);
  const users = extractUsers(text, assumptions);
  const peakRps = extractPeakRps(text, users, pattern.key, assumptions);
  const { storageGb, dataOutGb } = extractStorageAndEgress(text, assumptions);
  const flags = detectFlags(text, assumptions);
  const traffic = synthesizeTraffic(pattern.key, peakRps, hourRange, text, assumptions);
  const name = deriveShortName(text, pattern.label);

  const rawWorkload = {
    users,
    traffic,
    storageGb,
    dataOutGb,
    needsOsControl: flags.needsOsControl,
    mustStayOnCampus: flags.mustStayOnCampus,
    isSharedAcademic: flags.isSharedAcademic,
    vmSize: flags.vmSize,
  };

  const validation = validateWorkloadInput(rawWorkload);
  if (!validation.valid) {
    throw new Error(`Fallback parser produced invalid input: ${validation.errors.join(' ')}`);
  }

  return {
    workload: {
      name,
      ...validation.data,
    },
    assumptions,
    parser: 'fallback',
  };
}

// ---------- Primary Gemini REST parser ----------

function buildGeminiPrompt(description) {
  const vmSizes = [config.validation.defaultVmSize, ...Object.keys(config.iaas.vms)].join(' | ');
  return [
    'Convert the cloud workload description below into ONLY a valid JSON object matching this exact schema:',
    '{',
    '  "name": string (short descriptive title, 2-6 words),',
    `  "users": integer (${config.validation.minUsers} to ${config.validation.maxUsers}),`,
    `  "traffic": array of exactly ${HOURS_IN_DAY} non-negative numbers (hourly req/s for hours 0-23),`,
    '  "storageGb": non-negative number,',
    '  "dataOutGb": non-negative number,',
    '  "needsOsControl": boolean,',
    '  "mustStayOnCampus": boolean,',
    '  "isSharedAcademic": boolean,',
    `  "vmSize": "${vmSizes}",`,
    '  "assumptions": array of short strings explaining any estimated or defaulted fields',
    '}',
    'Do not include markdown or any text outside the JSON object.',
    '',
    `Description: """${description.trim()}"""`,
  ].join('\n');
}

async function parseWithGemini(description, apiKey) {
  const model = (process.env.GEMINI_MODEL || '').trim() || DEFAULT_GEMINI_MODEL;
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent`;

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), GEMINI_TIMEOUT_MS);

  try {
    const response = await fetch(endpoint, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-goog-api-key': apiKey,
      },
      signal: controller.signal,
      body: JSON.stringify({
        contents: [
          {
            role: 'user',
            parts: [{ text: buildGeminiPrompt(description) }],
          },
        ],
        generationConfig: {
          responseMimeType: 'application/json',
          temperature: 0.1,
        },
      }),
    });

    if (!response.ok) {
      throw new Error(`Gemini API returned HTTP ${response.status}`);
    }

    const payload = await response.json();
    const parts = payload?.candidates?.[0]?.content?.parts;
    const rawText = Array.isArray(parts)
      ? parts.map((p) => (typeof p?.text === 'string' ? p.text : '')).join('\n')
      : '';

    if (!rawText.trim()) {
      throw new Error('Gemini API returned an empty response');
    }

    const parsed = JSON.parse(extractJsonText(rawText));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Gemini output was not a JSON object');
    }

    const validation = validateWorkloadInput(stripName(parsed));
    if (!validation.valid) {
      throw new Error(`Gemini output failed validation: ${validation.errors.join(' ')}`);
    }

    const name =
      typeof parsed.name === 'string' && parsed.name.trim()
        ? parsed.name.trim()
        : deriveShortName(description, 'Parsed Workload');

    const assumptions = Array.isArray(parsed.assumptions)
      ? parsed.assumptions
          .filter((item) => typeof item === 'string' && item.trim())
          .map((item) => item.trim())
      : [];

    return {
      workload: {
        name,
        ...validation.data,
      },
      assumptions,
      parser: 'gemini',
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

/**
 * Parse a natural-language workload description into a validated CloudWise input object.
 * Always falls back cleanly to the deterministic parser if GEMINI_API_KEY is missing,
 * times out, fails, or returns unusable JSON.
 */
async function parseWorkloadDescription(description) {
  const apiKey = (process.env.GEMINI_API_KEY || '').trim();
  if (!apiKey) {
    return parseWithFallback(description);
  }

  try {
    return await parseWithGemini(description, apiKey);
  } catch (err) {
    const reason = err && err.name === 'AbortError' ? 'timed out' : err.message;
    return parseWithFallback(description, [
      `Gemini parser unavailable (${reason}); used deterministic fallback parser.`,
    ]);
  }
}

module.exports = { parseWorkloadDescription };
