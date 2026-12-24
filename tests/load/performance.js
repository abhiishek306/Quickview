import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { check, sleep } from 'k6';
import exec from 'k6/execution';

http.setResponseCallback(http.expectedStatuses(200, 409));

const successfulCheckoutLatency = new Trend('successful_checkout_latency', true);
const rejectedCheckoutLatency = new Trend('rejected_checkout_latency', true);
const redisLockLatency = new Trend('redis_lock_acquisition_latency', true);
const databaseTransactionLatency = new Trend('database_transaction_latency', true);
const webhookLatency = new Trend('webhook_processing_latency', true);
const seatSyncLatency = new Trend('seat_synchronization_latency', true);
const successfulCheckouts = new Counter('successful_checkouts');
const rejectedCheckouts = new Counter('rejected_checkouts');
const unexpectedResponses = new Counter('unexpected_responses');
const backendResponses = new Counter('backend_responses');

const scenarioDefinitions = {
  normal_booking_traffic: {
    executor: 'constant-arrival-rate',
    exec: 'normalTraffic',
    rate: 100,
    timeUnit: '1s',
    duration: __ENV.LOAD_TEST_DURATION || '60s',
    preAllocatedVUs: 200,
    maxVUs: 1000,
  },
  large_seat_map: {
    executor: 'ramping-arrival-rate',
    exec: 'largeSeatMap',
    startRate: 1,
    timeUnit: '1s',
    stages: [
      { target: 50, duration: '10s' },
      { target: 75, duration: '20s' },
      { target: 100, duration: '20s' },
      { target: 100, duration: '80s' },
    ],
    preAllocatedVUs: 100,
    maxVUs: 1000,
  },
  duplicate_webhooks: {
    executor: 'shared-iterations',
    exec: 'duplicateWebhooks',
    vus: 50,
    iterations: 100,
    maxDuration: '5m',
  },
  payment_expiry_race: {
    executor: 'shared-iterations',
    exec: 'paymentExpiryRace',
    vus: 50,
    iterations: 1000,
    maxDuration: '5m',
  },
};

const selectedScenario = __ENV.LOAD_TEST_SCENARIO || 'normal_booking_traffic';
if (!scenarioDefinitions[selectedScenario]) {
  throw new Error(`Unknown LOAD_TEST_SCENARIO "${selectedScenario}".`);
}

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
  scenarios: { [selectedScenario]: scenarioDefinitions[selectedScenario] },
};

const baseUrl = () => __ENV.LOAD_TEST_BASE_URL || 'http://127.0.0.1:3000';
const showId = () => __ENV.LOAD_TEST_SHOW_ID || '66f000000000000000000001';
const userPrefix = () => __ENV.LOAD_TEST_USER_PREFIX || `load-${__ENV.LOAD_TEST_RUN_ID || 'local'}`;
const headers = () => ({
  'Content-Type': 'application/json',
  'x-load-test-run': 'true',
  'x-load-test-run-id': __ENV.LOAD_TEST_RUN_ID || 'local',
  'x-load-test-user': `${userPrefix()}-${__VU}-${__ITER}`,
});

function requestCheckout(seatId) {
  const startedAt = Date.now();
  const response = http.post(
    `${baseUrl()}/api/booking/create`,
    JSON.stringify({ showId: showId(), selectedSeats: [seatId] }),
    { headers: headers(), tags: { metric: 'checkout' } },
  );
  const elapsed = Date.now() - startedAt;
  backendResponses.add(1, { backend: response.headers['X-Backend'] || 'direct' });
  if (response.status !== 200 && response.status !== 409) {
    unexpectedResponses.add(1);
    if (__VU <= 10 && __ITER === 0) {
      console.error(`Unexpected checkout response: status=${response.status} error=${response.error || ''} body=${response.body.slice(0, 200)}`);
    }
  }

  if (response.status === 200) {
    successfulCheckouts.add(1);
    successfulCheckoutLatency.add(elapsed);
  } else if (response.status === 409 || response.status >= 500) {
    rejectedCheckouts.add(1);
    rejectedCheckoutLatency.add(elapsed);
  }

  try {
    const body = response.json();
    if (body.timings?.redisLockLatencyMs !== undefined) redisLockLatency.add(body.timings.redisLockLatencyMs);
    if (body.timings?.databaseTransactionLatencyMs !== undefined) {
      databaseTransactionLatency.add(body.timings.databaseTransactionLatencyMs);
    }
    if (body.timings?.seatSyncLatencyMs !== undefined) seatSyncLatency.add(body.timings.seatSyncLatencyMs);
  } catch {
    if (response.status === 200) throw new Error('Successful checkout returned invalid JSON.');
  }

  return response;
}

const seatIdForIndex = (index) => {
  const row = index % 676;
  const rowLabel = String.fromCharCode(65 + (row % 26))
    + (row >= 26 ? String.fromCharCode(65 + Math.floor(row / 26)) : '');
  const seatNumber = Math.floor(index / 676) + 1;
  return `${rowLabel}${seatNumber}`;
};

export function normalTraffic() {
  const runOffset = Number.parseInt(__ENV.LOAD_TEST_RUN_INDEX || '0', 10) * 1000000;
  const index = runOffset + ((__VU - 1) * 1000) + __ITER;
  requestCheckout(seatIdForIndex(index));
}

export function largeSeatMap() {
  if (exec.scenario.iterationInTest >= 10000) return;
  const runOffset = Number.parseInt(__ENV.LOAD_TEST_RUN_INDEX || '0', 10) * 1000000;
  const index = runOffset + exec.scenario.iterationInTest;
  requestCheckout(seatIdForIndex(index));
}

export function duplicateWebhooks() {
  const index = Number.parseInt(__ENV.LOAD_TEST_RUN_INDEX || '0', 10) * 1000 + exec.scenario.iterationInTest;
  const bookingResponse = requestCheckout(seatIdForIndex(index));
  if (bookingResponse.status !== 200) return;
  const booking = bookingResponse.json();

  for (let event = 0; event < 10; event += 1) {
    const response = http.post(
      `${baseUrl()}/api/booking/load-test/webhook`,
      JSON.stringify({ bookingId: booking.bookingId, eventId: `evt-load-${index}-${event}` }),
      { headers: headers() },
    );
    if (response.status === 200) {
      try {
        const body = response.json();
        if (body.timings?.webhookProcessingLatencyMs !== undefined) {
          webhookLatency.add(body.timings.webhookProcessingLatencyMs);
        }
        if (body.timings?.databaseTransactionLatencyMs !== undefined) {
          databaseTransactionLatency.add(body.timings.databaseTransactionLatencyMs);
        }
        if (body.timings?.seatSyncLatencyMs !== undefined) seatSyncLatency.add(body.timings.seatSyncLatencyMs);
      } catch {
        throw new Error('Successful webhook response returned invalid JSON.');
      }
    } else if (response.status !== 409) {
      unexpectedResponses.add(1);
    }
  }
}

export function paymentExpiryRace() {
  const index = Number.parseInt(__ENV.LOAD_TEST_RUN_INDEX || '0', 10) * 1000 + exec.scenario.iterationInTest;
  const createResponse = requestCheckout(seatIdForIndex(index));
  if (createResponse.status !== 200) return;
  const booking = createResponse.json();
  const holdTtlMs = Number.parseInt(__ENV.LOAD_TEST_HOLD_TTL_MS || '2000', 10);
  sleep(Math.random() * holdTtlMs * 1.25 / 1000);

  const confirmation = http.post(
    `${baseUrl()}/api/booking/load-test/confirm`,
    JSON.stringify({ bookingId: booking.bookingId }),
    { headers: headers() },
  );
  if (confirmation.status !== 200 && confirmation.status !== 409) unexpectedResponses.add(1);
  check(confirmation, { 'confirmation response is expected': (response) => [200, 409].includes(response.status) });
}

export function handleSummary(data) {
  return { [__ENV.LOAD_TEST_SUMMARY_PATH || 'k6-summary.json']: JSON.stringify(data) };
}
