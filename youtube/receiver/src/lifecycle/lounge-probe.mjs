import { LOUNGE_PROBE_URL } from '../config/receiver-config.mjs';

const PROBE_TIMEOUT_MS = 10_000;

export const PROBE_RESULT = Object.freeze({
  REACHABLE: 'reachable', REJECTED: 'rejected', UNREACHABLE: 'unreachable',
});

function transportCause(error) {
  const cause = error?.cause ?? error;
  const name = /^\w{1,60}$/.test(cause?.name ?? '') ? cause.name : 'Error';
  const code = /^[A-Z][A-Z0-9_]{1,40}$/.test(cause?.code ?? '') ? ` (${cause.code})` : '';
  return name + code;
}

export async function probeLounge(signal, { url = LOUNGE_PROBE_URL, timeoutMs = PROBE_TIMEOUT_MS } = {}) {
  const deadline = AbortSignal.timeout(timeoutMs);
  let response;
  try {
    response = await fetch(url, { method: 'GET', redirect: 'manual', signal: AbortSignal.any([signal, deadline]) });
  } catch (error) {
    signal.throwIfAborted();
    return { result: PROBE_RESULT.UNREACHABLE, cause: transportCause(error) };
  }
  // Header receipt already distinguishes reachability; never wait for a response body.
  await response.body?.cancel().catch(() => {});
  signal.throwIfAborted();
  return response.status === 204 ? { result: PROBE_RESULT.REACHABLE }
    : { result: PROBE_RESULT.REJECTED, status: response.status };
}
