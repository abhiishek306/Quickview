import http from 'k6/http';
import { Counter, Trend } from 'k6/metrics';
import { sleep } from 'k6';

http.setResponseCallback(http.expectedStatuses(200, 409));

const lockLatency = new Trend('seat_lock_latency', true);
const successfulCheckoutLatency = new Trend('successful_checkout_latency', true);
const rejectedCheckoutLatency = new Trend('rejected_checkout_latency', true);
const redisLockLatency = new Trend('redis_lock_acquisition_latency', true);
const databaseTransactionLatency = new Trend('database_transaction_latency', true);
const seatSyncLatency = new Trend('seat_synchronization_latency', true);
const conflictResponses = new Counter('contention_409');
const serverErrors = new Counter('contention_5xx');
const unexpectedResponses = new Counter('contention_unexpected');
const successfulCheckouts = new Counter('successful_checkouts');
const allSeatIds = Array.from({ length: 10 }, (_, rowIndex) =>
  Array.from({ length: 9 }, (_, seatIndex) => `${String.fromCharCode(65 + rowIndex)}${seatIndex + 1}`)
).flat();

export const options = {
  summaryTrendStats: ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'],
  scenarios: {
    seat_contention: {
      executor: 'ramping-vus',
      startVUs: 0,
      stages: [
        { duration: '15s', target: 1000 },
        { duration: '2s', target: 0 },
      ],
      gracefulRampDown: '0s',
    },
  },
};

export default function () {
  if (__ITER > 0) {
    sleep(1);
    return;
  }

  const seatGroup = (__VU - 1) % (allSeatIds.length / 10);
  const seatIds = allSeatIds.slice(seatGroup * 10, (seatGroup + 1) * 10);
  const headers = {
    'Content-Type': 'application/json',
    'x-load-test-run': 'true',
    'x-load-test-user': `${__ENV.LOAD_TEST_USER_PREFIX || 'load-contention'}-${__VU}`,
  };
  const startedAt = Date.now();
  const response = http.post(
    `${__ENV.LOAD_TEST_BASE_URL}/api/booking/create`,
    JSON.stringify({ showId: __ENV.LOAD_TEST_SHOW_ID, selectedSeats: seatIds }),
    { headers },
  );
  const checkoutLatency = Date.now() - startedAt;
  lockLatency.add(checkoutLatency);

  if (response.status === 409) {
    rejectedCheckoutLatency.add(checkoutLatency);
    conflictResponses.add(1);
    return;
  }
  if (response.status >= 500 || response.status === 0) {
    rejectedCheckoutLatency.add(checkoutLatency);
    serverErrors.add(1);
    return;
  }
  if (response.status !== 200) {
    rejectedCheckoutLatency.add(checkoutLatency);
    unexpectedResponses.add(1);
    return;
  }

  let booking;
  try {
    booking = response.json();
  } catch {
    unexpectedResponses.add(1);
    return;
  }
  if (!booking?.success || !booking.bookingId) {
    unexpectedResponses.add(1);
    return;
  }
  successfulCheckoutLatency.add(checkoutLatency);
  successfulCheckouts.add(1);
  if (booking.timings) {
    redisLockLatency.add(booking.timings.redisLockLatencyMs);
    databaseTransactionLatency.add(booking.timings.databaseTransactionLatencyMs);
    seatSyncLatency.add(booking.timings.seatSyncLatencyMs);
  }

  const confirmation = http.post(
    `${__ENV.LOAD_TEST_BASE_URL}/api/booking/load-test/confirm`,
    JSON.stringify({ bookingId: booking.bookingId }),
    { headers },
  );
  if (confirmation.status === 409) {
    conflictResponses.add(1);
  } else if (confirmation.status >= 500 || confirmation.status === 0) {
    serverErrors.add(1);
  } else if (confirmation.status !== 200) {
    unexpectedResponses.add(1);
  } else {
    try {
      const confirmationBody = confirmation.json();
      if (confirmationBody.timings?.databaseTransactionLatencyMs !== undefined) {
        databaseTransactionLatency.add(confirmationBody.timings.databaseTransactionLatencyMs);
      }
      if (confirmationBody.timings?.seatSyncLatencyMs !== undefined) {
        seatSyncLatency.add(confirmationBody.timings.seatSyncLatencyMs);
      }
    } catch {
      unexpectedResponses.add(1);
    }
  }
}

export function handleSummary(data) {
  return {
    [__ENV.LOAD_TEST_SUMMARY_PATH]: JSON.stringify(data),
  };
}