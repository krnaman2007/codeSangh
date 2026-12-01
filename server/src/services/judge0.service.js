import env from '../config/env.js';
import { LIMITS } from '../constants/limits.js';
import ApiError from '../utils/ApiError.js';

const MAX_OUTPUT_BYTES = 100 * 1024; // 100 KB per stream (Blueprint Section 5.6 & 9.1)

function getJudge0Settings() {
  const rawApiUrl =
    process.env.ONLINECOMPILER_API_URL !== undefined
      ? process.env.ONLINECOMPILER_API_URL
      : process.env.JUDGE0_API_URL !== undefined
        ? process.env.JUDGE0_API_URL
        : env.ONLINECOMPILER_API_URL || env.JUDGE0_API_URL || 'https://api.onlinecompiler.io/api/judge0';
  const apiUrl = String(rawApiUrl).trim().replace(/\/+$/, '');

  const rawApiKey =
    process.env.ONLINECOMPILER_API_KEY !== undefined
      ? process.env.ONLINECOMPILER_API_KEY
      : process.env.JUDGE0_API_KEY !== undefined
        ? process.env.JUDGE0_API_KEY
        : env.ONLINECOMPILER_API_KEY || env.JUDGE0_API_KEY || '';
  const apiKey = String(rawApiKey).trim();

  const apiHost = (process.env.JUDGE0_API_HOST !== undefined ? process.env.JUDGE0_API_HOST : env.JUDGE0_API_HOST || '').trim();
  const requestTimeoutMs =
    parseInt(process.env.ONLINECOMPILER_REQUEST_TIMEOUT_MS || process.env.JUDGE0_REQUEST_TIMEOUT_MS, 10) || 5000;
  const pollIntervalMs =
    parseInt(process.env.ONLINECOMPILER_POLL_INTERVAL_MS || process.env.JUDGE0_POLL_INTERVAL_MS, 10) || 500;
  const pollTimeoutMs =
    parseInt(process.env.ONLINECOMPILER_POLL_TIMEOUT_MS || process.env.JUDGE0_POLL_TIMEOUT_MS, 10) || 15_000;

  const lowerUrl = apiUrl.toLowerCase();
  const isRapidApi = lowerUrl.includes('rapidapi');
  const isOnlineCompiler = lowerUrl.includes('onlinecompiler.io');

  return {
    apiUrl,
    apiKey,
    apiHost,
    isRapidApi,
    isOnlineCompiler,
    requestTimeoutMs,
    pollIntervalMs,
    pollTimeoutMs,
  };
}

/**
 * Returns true when code execution credentials/endpoint are configured cleanly.
 */
export function isJudge0Configured() {
  const { apiUrl, apiKey, isRapidApi, isOnlineCompiler } = getJudge0Settings();
  if (!apiUrl) return false;
  if ((isRapidApi || isOnlineCompiler) && !apiKey) return false;
  return true;
}

export const isOnlineCompilerConfigured = isJudge0Configured;

/**
 * Maps Judge0 status IDs to DevSync standard status strings (Blueprint Section 9.1)
 */
export function mapJudge0Status(statusId) {
  switch (statusId) {
    case 3:
      return 'success'; // Accepted
    case 5:
      return 'timeout'; // Time Limit Exceeded
    case 6:
      return 'compilation_error'; // Compilation Error
    default:
      return 'error'; // Wrong Answer, Runtime Error (7-12), System Error (13-14)
  }
}

function capOutputUtf8(text) {
  if (text === null || text === undefined) return null;
  const str = String(text);
  if (Buffer.byteLength(str, 'utf8') <= MAX_OUTPUT_BYTES) return str;
  return Buffer.from(str, 'utf8').subarray(0, MAX_OUTPUT_BYTES).toString('utf8');
}

function decodeBase64Field(val) {
  if (val === null || val === undefined || val === '') return null;
  try {
    const cleaned = String(val).replace(/\s+/g, '');
    const decoded = Buffer.from(cleaned, 'base64').toString('utf8');
    return capOutputUtf8(decoded);
  } catch {
    return capOutputUtf8(String(val));
  }
}

function buildHeaders(settings) {
  const headers = { 'Content-Type': 'application/json' };
  if (settings.apiKey) {
    if (settings.isRapidApi) {
      headers['x-rapidapi-key'] = settings.apiKey;
      if (settings.apiHost) headers['x-rapidapi-host'] = settings.apiHost;
    } else {
      headers['X-Auth-Token'] = settings.apiKey;
      headers['Authorization'] = `Bearer ${settings.apiKey}`;
    }
  }
  return headers;
}

async function fetchWithTimeout(url, options, timeoutMs) {
  try {
    return await fetch(url, {
      ...options,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    if (err?.name === 'TimeoutError' || err?.name === 'AbortError') {
      throw new ApiError(
        504,
        'EXECUTION_FAILED',
        'Judge0 execution provider timed out while responding.'
      );
    }
    throw new ApiError(
      503,
      'JUDGE0_UNAVAILABLE',
      'Code execution service (Judge0) is unreachable.'
    );
  }
}

/**
 * Executes source code exclusively via remote/self-hosted Judge0 API using
 * base64-encoded async submission (`wait=false`) + bounded polling (Blueprint Section 9.1).
 */
export async function executeCode({ sourceCode, judge0Id, stdin = '' }) {
  if (!isJudge0Configured()) {
    throw new ApiError(
      503,
      'JUDGE0_UNAVAILABLE',
      'Code execution service (Judge0) is unavailable or not configured.'
    );
  }

  const settings = getJudge0Settings();
  const headers = buildHeaders(settings);
  const startMs = Date.now();

  const submitUrl = `${settings.apiUrl}/submissions?base64_encoded=true&wait=false`;
  const submitPayload = {
    language_id: judge0Id,
    source_code: Buffer.from(sourceCode || '', 'utf8').toString('base64'),
    stdin: Buffer.from(stdin || '', 'utf8').toString('base64'),
    cpu_time_limit: LIMITS.JUDGE0_CPU_LIMIT_SEC,
    memory_limit: LIMITS.JUDGE0_MEMORY_LIMIT_KB,
  };

  const submitRes = await fetchWithTimeout(
    submitUrl,
    {
      method: 'POST',
      headers,
      body: JSON.stringify(submitPayload),
    },
    settings.requestTimeoutMs
  );

  if (submitRes.status === 429) {
    throw new ApiError(429, 'RATE_LIMITED', 'Judge0 provider rate limit reached.');
  }
  if (submitRes.status === 401 || submitRes.status === 403 || submitRes.status >= 500) {
    throw new ApiError(
      503,
      'JUDGE0_UNAVAILABLE',
      `Code execution service (Judge0) returned HTTP ${submitRes.status}.`
    );
  }
  if (!submitRes.ok) {
    throw new ApiError(
      502,
      'EXECUTION_FAILED',
      `Judge0 rejected execution submission (HTTP ${submitRes.status}).`
    );
  }

  let submitJson;
  try {
    submitJson = await submitRes.json();
  } catch {
    throw new ApiError(502, 'EXECUTION_FAILED', 'Invalid response from Judge0 submission API.');
  }

  const token = submitJson?.token;
  if (!token) {
    throw new ApiError(502, 'EXECUTION_FAILED', 'Judge0 did not return a submission token.');
  }

  const pollUrl = `${settings.apiUrl}/submissions/${encodeURIComponent(token)}?base64_encoded=true&fields=status,stdout,stderr,compile_output,time,memory,exit_code`;
  const deadline = Date.now() + settings.pollTimeoutMs;
  const maxPolls = Math.max(1, Math.ceil(settings.pollTimeoutMs / settings.pollIntervalMs) + 2);

  for (let attempt = 0; attempt < maxPolls; attempt++) {
    const pollRes = await fetchWithTimeout(
      pollUrl,
      { method: 'GET', headers },
      settings.requestTimeoutMs
    );

    if (pollRes.status === 429) {
      throw new ApiError(429, 'RATE_LIMITED', 'Judge0 provider rate limit reached while polling.');
    }
    if (pollRes.status >= 500 || pollRes.status === 401 || pollRes.status === 403) {
      throw new ApiError(
        503,
        'JUDGE0_UNAVAILABLE',
        `Judge0 polling unavailable (HTTP ${pollRes.status}).`
      );
    }
    if (!pollRes.ok) {
      throw new ApiError(
        502,
        'EXECUTION_FAILED',
        `Judge0 polling failed (HTTP ${pollRes.status}).`
      );
    }

    let data;
    try {
      data = await pollRes.json();
    } catch {
      throw new ApiError(502, 'EXECUTION_FAILED', 'Invalid JSON while polling Judge0.');
    }

    const statusId = data?.status?.id;
    if (typeof statusId === 'number' && statusId > 2) {
      const mappedStatus = mapJudge0Status(statusId);
      const parsedTime =
        data.time !== null && data.time !== undefined && data.time !== '' && !Number.isNaN(Number(data.time))
          ? Number(data.time)
          : null;
      const parsedMemory =
        data.memory !== null && data.memory !== undefined && data.memory !== '' && !Number.isNaN(Number(data.memory))
          ? parseInt(data.memory, 10)
          : null;

      return {
        status: mappedStatus,
        statusId,
        statusDescription: data.status?.description || mappedStatus,
        stdout: decodeBase64Field(data.stdout),
        stderr: decodeBase64Field(data.stderr),
        compileOutput: decodeBase64Field(data.compile_output),
        exitCode:
          data.exit_code !== null && data.exit_code !== undefined
            ? Number(data.exit_code)
            : statusId === 3
              ? 0
              : 1,
        time: parsedTime,
        memory: parsedMemory,
        durationMs: Date.now() - startMs,
        token: String(token),
      };
    }

    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await new Promise((resolve) => setTimeout(resolve, Math.min(settings.pollIntervalMs, remaining)));
  }

  throw new ApiError(
    504,
    'EXECUTION_FAILED',
    'Code execution timed out while waiting for Judge0 result.'
  );
}

export { executeCode as executeOnlineCompiler };
