import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import Booking from '../../server/models/Booking.js';
import LedgerTransaction from '../../server/models/LedgerTransaction.js';
import RefundOutbox from '../../server/models/RefundOutbox.js';
import Show from '../../server/models/Show.js';
import { getLedgerBalances, recordBookingPaymentAtomically } from '../../server/services/ledger.js';
import { claimNextRefund, processClaimedRefund } from '../../server/services/refundWorker.js';
import { confirmPaidBooking } from '../../server/services/bookingConfirmation.js';
import { closeRedis, getRedisClient, initializeRedis } from '../../server/services/redis.js';
import { getSeatLocks } from '../../server/services/seatLocks.js';
import { resolveMongoUri } from '../../server/configs/db.js';
import { createMockStripeRefund } from './mock_stripe_refunds.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const showId = process.env.LOAD_TEST_SHOW_ID;
const summaryPath = process.env.LOAD_TEST_SUMMARY_PATH;
const apiBaseUrl = process.env.LOAD_TEST_API_URL || 'http://api:3000';

const printRow = (label, value, result = '') => {
  console.log(`| ${label.padEnd(27)} | ${String(value).padEnd(14)} | ${result.padEnd(8)} |`);
};
const wait = (milliseconds) => new Promise((resolve) => setTimeout(resolve, milliseconds));
const median = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2
    ? sorted[middle]
    : (sorted[middle - 1] + sorted[middle]) / 2;
};

const verifyAnonymousWritesRejected = async () => {
  const headers = { 'content-type': 'application/json' };
  const [bookingResponse, showResponse] = await Promise.all([
    fetch(`${apiBaseUrl}/api/booking/create`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    }),
    fetch(`${apiBaseUrl}/api/show/add`, {
      method: 'POST',
      headers,
      body: JSON.stringify({}),
    }),
  ]);

  const rejected = bookingResponse.status === 401 && showResponse.status === 401;
  if (!rejected) {
    console.error(
      `Unauthenticated writes returned booking=${bookingResponse.status}, show=${showResponse.status}; expected 401 for both.`,
    );
  }
  return rejected;
};

const verifyTransactionRollback = async (showId) => {
  const bookingId = new mongoose.Types.ObjectId();
  const idempotencyKey = `rollback-verification:${bookingId}`;
  const session = await mongoose.startSession();
  let injectedFailureObserved = false;

  try {
    await session.withTransaction(async () => {
      await Booking.create([{
        _id: bookingId,
        user: 'rollback-verification',
        show: showId,
        amount: 1,
        bookedSeats: ['Z99'],
      }], { session });
      await LedgerTransaction.create([{
        idempotencyKey,
        bookingId,
        kind: 'payment',
        entries: [
          { account: 'stripe_clearing', direction: 'debit', amountMinorUnits: 100 },
          { account: 'ticket_revenue', direction: 'credit', amountMinorUnits: 100 },
        ],
      }], { session });
      throw new Error('injected transaction abort');
    });
  } catch (error) {
    if (error.message !== 'injected transaction abort') {
      throw error;
    }
    injectedFailureObserved = true;
  } finally {
    await session.endSession();
  }

  const [booking, transaction] = await Promise.all([
    Booking.findById(bookingId).lean(),
    LedgerTransaction.findOne({ idempotencyKey }).lean(),
  ]);
  return injectedFailureObserved && !booking && !transaction;
};

const verifyPaymentIdempotency = async (showId) => {
  const booking = await Booking.create({
    user: 'ledger-idempotency-verification',
    show: showId,
    amount: 1,
    bookedSeats: ['Z98'],
  });
  try {
    await Promise.all(Array.from({ length: 8 }, () => (
      recordBookingPaymentAtomically({ booking })
    )));
    return await LedgerTransaction.countDocuments({
      bookingId: booking._id,
      kind: 'payment',
    }) === 1;
  } finally {
    await Promise.all([
      Booking.deleteOne({ _id: booking._id }),
      LedgerTransaction.deleteMany({ bookingId: booking._id }),
    ]);
  }
};

const verifyProcessCrashRecovery = async (showId) => {
  const bookingId = new mongoose.Types.ObjectId();
  const idempotencyKey = `crash-verification:${bookingId}`;
  const worker = spawn(process.execPath, [
    fileURLToPath(new URL('./crash_injection_worker.js', import.meta.url)),
  ], {
    env: { ...process.env, bookingId: bookingId.toString(), idempotencyKey, showId },
    stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
  });

  const ready = new Promise((resolve, reject) => {
    const timeout = setTimeout(() => reject(new Error('Crash injection worker timed out.')), 15000);
    worker.on('message', (message) => {
      if (message.error) {
        clearTimeout(timeout);
        reject(new Error(message.error));
      } else if (message.ready) {
        clearTimeout(timeout);
        resolve();
      }
    });
    worker.once('error', (error) => {
      clearTimeout(timeout);
      reject(error);
    });
    worker.once('exit', (code) => {
      clearTimeout(timeout);
      reject(new Error(`Crash injection worker exited before ready (${code}).`));
    });
  });

  try {
    await ready;
    const workerExit = new Promise((resolve) => worker.once('exit', resolve));
    if (!worker.kill('SIGKILL')) {
      throw new Error('Could not terminate the crash injection worker.');
    }
    await workerExit;

    const [booking, transaction] = await Promise.all([
      Booking.findById(bookingId).lean(),
      LedgerTransaction.findOne({ idempotencyKey }).lean(),
    ]);
    if (booking || transaction) {
      return false;
    }

    const recoverySession = await mongoose.startSession();
    try {
      await recoverySession.withTransaction(async () => {
        await Booking.create([{
          _id: bookingId,
          user: 'crash-injection-recovery',
          show: showId,
          amount: 1,
          bookedSeats: ['Z99'],
        }], { session: recoverySession });
        await LedgerTransaction.create([{
          idempotencyKey,
          bookingId,
          kind: 'payment',
          entries: [
            { account: 'stripe_clearing', direction: 'debit', amountMinorUnits: 100 },
            { account: 'ticket_revenue', direction: 'credit', amountMinorUnits: 100 },
          ],
        }], { session: recoverySession });
      });
      return Boolean(
        await Booking.exists({ _id: bookingId })
        && await LedgerTransaction.exists({ idempotencyKey }),
      );
    } finally {
      await recoverySession.endSession();
      await Promise.all([
        Booking.deleteOne({ _id: bookingId }),
        LedgerTransaction.deleteOne({ idempotencyKey }),
      ]);
    }
  } finally {
    if (worker.exitCode === null && worker.signalCode === null) {
      worker.kill('SIGKILL');
    }
  }
};

const verifyRefundWorkerCrashRecovery = async (showId) => {
  const refunds = mongoose.connection.collection('mock_stripe_refunds');
  await refunds.createIndex({ idempotencyKey: 1 }, { unique: true });
  const recoveryTimes = [];

  for (let trial = 0; trial < 5; trial += 1) {
    const booking = await Booking.create({
      user: `refund-crash-${trial}`,
      show: showId,
      amount: 1,
      bookedSeats: [`Q${trial + 1}`],
      paymentIntentId: `pi_refund_crash_${trial}`,
      fencingToken: `refund-crash-${trial}`,
    });
    const idempotencyKey = `refund_expired_${booking._id}_${booking.fencingToken}`;
    let worker;

    try {
      await recordBookingPaymentAtomically({ booking, paymentIntentId: booking.paymentIntentId });
      const intent = await RefundOutbox.create({
        bookingId: booking._id,
        idempotencyKey,
        paymentIntentId: booking.paymentIntentId,
        fencingToken: booking.fencingToken,
        amountMinorUnits: 100,
        nextAttemptAt: new Date(0),
      });
      const claimedIntent = await claimNextRefund({ intentId: intent._id });
      if (!claimedIntent) return false;

      worker = spawn(process.execPath, [
        fileURLToPath(new URL('./refund_crash_worker.js', import.meta.url)),
      ], {
        env: {
          ...process.env,
          MONGODB_URI: resolveMongoUri(),
          REFUND_INTENT_ID: intent._id.toString(),
        },
        stdio: ['ignore', 'inherit', 'inherit', 'ipc'],
      });

      const observedExternalRefund = await new Promise((resolve, reject) => {
        const timeout = setTimeout(() => reject(new Error('Refund crash worker timed out.')), 15000);
        worker.on('message', (message) => {
          if (message.error) {
            clearTimeout(timeout);
            reject(new Error(message.error));
          } else if (message.refundCreated) {
            clearTimeout(timeout);
            resolve(message.refundCreated);
          }
        });
        worker.once('error', (error) => {
          clearTimeout(timeout);
          reject(error);
        });
        worker.once('exit', (code) => {
          clearTimeout(timeout);
          reject(new Error(`Refund worker exited before Stripe success (${code}).`));
        });
      });

      const workerExit = new Promise((resolve) => worker.once('exit', resolve));
      const recoveryStartedAt = Date.now();
      if (!worker.kill('SIGKILL')) {
        throw new Error('Could not terminate the refund worker.');
      }
      await workerExit;

      const persistedRefund = await refunds.findOne({ idempotencyKey });
      const unpostedRefundCount = await LedgerTransaction.countDocuments({
        bookingId: booking._id,
        kind: 'refund',
      });
      if (!persistedRefund || persistedRefund.refundId !== observedExternalRefund || unpostedRefundCount !== 0) {
        return false;
      }

      const recoveryDeadline = recoveryStartedAt + 45000;
      let retryIntent = null;
      while (!retryIntent && Date.now() < recoveryDeadline) {
        retryIntent = await claimNextRefund({ intentId: intent._id });
        if (!retryIntent) await wait(500);
      }
      if (!retryIntent) return false;
      await processClaimedRefund(retryIntent, { createRefund: createMockStripeRefund });

      const [completedIntent, externalRefundCount, refundLedgerCount] = await Promise.all([
        RefundOutbox.findById(intent._id).lean(),
        refunds.countDocuments({ idempotencyKey }),
        LedgerTransaction.countDocuments({ bookingId: booking._id, kind: 'refund' }),
      ]);
      if (
        completedIntent?.state !== 'completed'
        || completedIntent.stripeRefundId !== observedExternalRefund
        || externalRefundCount !== 1
        || refundLedgerCount !== 1
      ) {
        return false;
      }
      recoveryTimes.push(Date.now() - recoveryStartedAt);
    } finally {
      if (worker && worker.exitCode === null && worker.signalCode === null) {
        worker.kill('SIGKILL');
      }
      await Promise.all([
        RefundOutbox.deleteMany({ bookingId: booking._id }),
        LedgerTransaction.deleteMany({ bookingId: booking._id }),
        Booking.deleteOne({ _id: booking._id }),
        refunds.deleteMany({ idempotencyKey }),
      ]);
    }
  }

  return recoveryTimes;
};

const verifyTransactionalRefundOutbox = async (showId) => {
  const validBooking = await Booking.create({
    user: 'refund-outbox-verification',
    show: showId,
    amount: 1,
    bookedSeats: ['W99'],
    fencingToken: `outbox-${randomUUID()}`,
  });
  const paymentIntentId = `pi_outbox_${randomUUID()}`;
  const idempotencyKey = `refund_expired_${validBooking._id}_${validBooking.fencingToken}`;
  try {
    const result = await confirmPaidBooking({
      bookingId: validBooking._id.toString(),
      userId: 'mismatched-user',
      showId,
      seatIds: ['W99'],
      fencingToken: validBooking.fencingToken,
      paymentIntentId,
      refundOnConflict: true,
    });
    const [persistedBooking, refundIntent, paymentCount] = await Promise.all([
      Booking.findById(validBooking._id).lean(),
      RefundOutbox.findOne({ idempotencyKey }).lean(),
      LedgerTransaction.countDocuments({ bookingId: validBooking._id, kind: 'payment' }),
    ]);
    if (
      result.status !== 'expired_conflict'
      || persistedBooking?.status !== 'EXPIRED_CONFLICT'
      || refundIntent?.state !== 'pending'
      || refundIntent.paymentIntentId !== paymentIntentId
      || refundIntent.amountMinorUnits !== 100
      || paymentCount !== 1
    ) {
      return false;
    }

    const invalidBooking = await Booking.create({
      user: 'refund-outbox-rollback',
      show: showId,
      amount: 0,
      bookedSeats: ['W98'],
      fencingToken: `outbox-rollback-${randomUUID()}`,
    });
    const invalidIntentKey = `refund_expired_${invalidBooking._id}_${invalidBooking.fencingToken}`;
    try {
      await confirmPaidBooking({
        bookingId: invalidBooking._id.toString(),
        userId: 'mismatched-user',
        showId,
        seatIds: ['W98'],
        fencingToken: invalidBooking.fencingToken,
        paymentIntentId: `pi_invalid_${randomUUID()}`,
        refundOnConflict: true,
      });
      return false;
    } catch (error) {
      const [rolledBackBooking, rolledBackIntent, rolledBackPayment] = await Promise.all([
        Booking.findById(invalidBooking._id).lean(),
        RefundOutbox.findOne({ idempotencyKey: invalidIntentKey }).lean(),
        LedgerTransaction.exists({ bookingId: invalidBooking._id, kind: 'payment' }),
      ]);
      return error instanceof RangeError
        && rolledBackBooking?.status === 'PENDING'
        && !rolledBackIntent
        && !rolledBackPayment;
    } finally {
      await Promise.all([
        RefundOutbox.deleteMany({ bookingId: invalidBooking._id }),
        LedgerTransaction.deleteMany({ bookingId: invalidBooking._id }),
        Booking.deleteOne({ _id: invalidBooking._id }),
      ]);
    }
  } finally {
    await Promise.all([
      RefundOutbox.deleteMany({ bookingId: validBooking._id }),
      LedgerTransaction.deleteMany({ bookingId: validBooking._id }),
      Booking.deleteOne({ _id: validBooking._id }),
    ]);
  }
};

const verifyConcurrentBalanceReads = async () => {
  const idempotencyPrefix = `concurrent-read:${randomUUID()}:`;
  const writes = Array.from({ length: 12 }, (_, index) => LedgerTransaction.create({
    idempotencyKey: `${idempotencyPrefix}${index}`,
    bookingId: new mongoose.Types.ObjectId(),
    kind: 'payment',
    entries: [
      { account: 'stripe_clearing', direction: 'debit', amountMinorUnits: 100 },
      { account: 'ticket_revenue', direction: 'credit', amountMinorUnits: 100 },
    ],
  }));
  try {
    const [ , reads] = await Promise.all([
      Promise.all(writes),
      Promise.all(Array.from({ length: 8 }, () => getLedgerBalances())),
    ]);
    return reads.every((balances) => (
      balances.reduce((total, balance) => total + balance.debitMinorUnits, 0)
      === balances.reduce((total, balance) => total + balance.creditMinorUnits, 0)
    ));
  } finally {
    await LedgerTransaction.deleteMany({ idempotencyKey: { $regex: `^${idempotencyPrefix}` } });
  }
};

const run = async () => {
  if (!showId || !summaryPath || !process.env.MONGODB_URI || !process.env.LOAD_TEST_USER_PREFIX) {
    throw new Error('LOAD_TEST_SHOW_ID, LOAD_TEST_SUMMARY_PATH, LOAD_TEST_USER_PREFIX, and MONGODB_URI are required.');
  }

  const summary = JSON.parse(await readFile(summaryPath, 'utf8'));
  await mongoose.connect(resolveMongoUri());
  try {
    await initializeRedis();
    if (!getRedisClient()) throw new Error('Redis is required for the refund-outbox transaction checks.');
    const anonymousWritesRejected = await verifyAnonymousWritesRejected();
    const scenario = process.env.LOAD_TEST_SCENARIO || 'normal_booking_traffic';
    if (scenario === 'payment_expiry_race') {
      const deadline = Date.now() + 30000;
      while (Date.now() < deadline) {
        const pendingBookings = await Booking.countDocuments({
          show: showId,
          user: { $regex: `^${process.env.LOAD_TEST_USER_PREFIX}-` },
          status: 'PENDING',
        });
        if (pendingBookings === 0) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    }

    const runBookings = await Booking.find({
      show: showId,
      user: { $regex: `^${process.env.LOAD_TEST_USER_PREFIX}-` },
    }).lean();
    const confirmedBookings = runBookings.filter((booking) => booking.status === 'CONFIRMED' && booking.isPaid);
    const confirmedSeats = confirmedBookings.flatMap((booking) => booking.bookedSeats.map(String));
    const confirmedBookingIds = confirmedBookings.map((booking) => booking._id);
    const paymentTransactions = await LedgerTransaction.find({
      bookingId: { $in: confirmedBookingIds },
      kind: 'payment',
    }).lean();
    const show = await Show.findById(showId).lean();
    const paymentTransactionsBalanced = paymentTransactions.every((transaction) => (
      transaction.entries.length === 2
      && transaction.entries[0].amountMinorUnits === transaction.entries[1].amountMinorUnits
      && transaction.entries[0].direction !== transaction.entries[1].direction
      && transaction.entries.some((entry) => entry.account === 'stripe_clearing' && entry.direction === 'debit')
      && transaction.entries.some((entry) => entry.account === 'ticket_revenue' && entry.direction === 'credit')
    ));
    const seatCounts = new Map();
    for (const seatId of runBookings.flatMap((booking) => booking.bookedSeats.map(String))) {
      seatCounts.set(seatId, (seatCounts.get(seatId) || 0) + 1);
    }
    const duplicateBookings = [...seatCounts.values()].filter((count) => count > 1).length;
    const confirmedSeatOwnershipMatches = confirmedBookings.every((booking) => (
      booking.bookedSeats.every((seatId) => show?.occupiedSeats?.[String(seatId)] === booking.user)
    ));
    const paymentCounts = new Map();
    for (const transaction of paymentTransactions) {
      const bookingId = transaction.bookingId.toString();
      paymentCounts.set(bookingId, (paymentCounts.get(bookingId) || 0) + 1);
    }
    const exactlyOnePaymentPerConfirmedBooking = confirmedBookings.every((booking) => (
      paymentCounts.get(booking._id.toString()) === 1
    ));
    const requestRate = summary.metrics.http_reqs?.values?.rate || 0;
    const successfulRequestCount = summary.metrics.successful_checkouts?.values?.count || 0;
    const unexpectedCount = summary.metrics.unexpected_responses?.values?.count
      || summary.metrics.contention_unexpected?.values?.count
      || 0;
    const failedRequests = summary.metrics.http_req_failed?.values?.passes || 0;
    const bookingCountMatchesSuccesses = runBookings.length === successfulRequestCount;
    const requiredConfirmedCount = scenario === 'seat_contention' ? 90 : null;
    const scenarioStateValid = scenario === 'normal_booking_traffic' || scenario === 'large_seat_map'
      ? runBookings.every((booking) => booking.status === 'PENDING' && !booking.isPaid)
      : scenario === 'payment_expiry_race'
        ? runBookings.every((booking) => (
          booking.status === 'CONFIRMED'
            ? booking.isPaid
            : ['EXPIRED', 'EXPIRED_CONFLICT'].includes(booking.status) && !booking.isPaid
        ))
        : runBookings.every((booking) => booking.status === 'CONFIRMED' && booking.isPaid);
    const expiredBookingCount = runBookings.filter((booking) => (
      ['EXPIRED', 'EXPIRED_CONFLICT'].includes(booking.status)
    )).length;
    const expiredBookings = runBookings.filter((booking) => (
      ['EXPIRED', 'EXPIRED_CONFLICT'].includes(booking.status)
    ));
    const checks = [
      ['Anonymous booking and show writes rejected', anonymousWritesRejected],
      ['DB booking count matches successful responses', bookingCountMatchesSuccesses],
      ['No duplicate seat assignments in run', duplicateBookings === 0],
      ['Confirmed seat ownership matches show state', confirmedSeatOwnershipMatches],
      ['One balanced payment entry per confirmed booking', exactlyOnePaymentPerConfirmedBooking
        && paymentTransactions.length === confirmedBookings.length
        && paymentTransactionsBalanced],
      ['Scenario booking states', scenarioStateValid],
      ['No unexpected HTTP responses', unexpectedCount === 0],
    ];
    if (requiredConfirmedCount !== null) {
      checks.push(['Ninety seats confirmed across contention groups', confirmedSeats.length === requiredConfirmedCount]);
    }
    if (scenario === 'large_seat_map') {
      checks.push([
        '10,000 distinct seat bookings',
        runBookings.length === 10000
          && new Set(runBookings.flatMap((booking) => booking.bookedSeats.map(String))).size === 10000,
      ]);
    }
    if (scenario === 'payment_expiry_race') {
      const activeSeatLocks = await getSeatLocks(showId);
      checks.push([
        'Expired bookings released their seat locks',
        expiredBookings.every((booking) => booking.bookedSeats.every((seatId) => (
          !activeSeatLocks.some((lock) => (
            lock.seatId === String(seatId) && lock.userId === booking.user
          ))
        ))),
      ]);
      checks.push([
        'Expired bookings do not own occupied seats',
        expiredBookings.every((booking) => booking.bookedSeats.every((seatId) => (
          show?.occupiedSeats?.[String(seatId)] !== booking.user
        ))),
      ]);
    }

    console.log(`Scenario: ${scenario}; run prefix: ${process.env.LOAD_TEST_USER_PREFIX}`);
    console.log('| Metric                         | Value          | Status   |');
    console.log('|--------------------------------|----------------|----------|');
    printRow('Requests/sec', requestRate.toFixed(2));
    for (const [label, metricName] of [
      ['Successful checkout', 'successful_checkout_latency'],
      ['Rejected checkout', 'rejected_checkout_latency'],
      ['Redis lock acquisition', 'redis_lock_acquisition_latency'],
      ['Database transaction', 'database_transaction_latency'],
      ['Webhook processing', 'webhook_processing_latency'],
      ['Seat synchronization', 'seat_synchronization_latency'],
    ]) {
      const metrics = summary.metrics[metricName]?.values || {};
      printRow(`${label} p50 (ms)`, (metrics['p(50)'] || 0).toFixed(2));
      printRow(`${label} p95 (ms)`, (metrics['p(95)'] || 0).toFixed(2));
      printRow(`${label} p99 (ms)`, (metrics['p(99)'] || 0).toFixed(2));
    }
    printRow('Successful booking rows (DB)', runBookings.length, bookingCountMatchesSuccesses ? 'PASS' : 'FAIL');
    printRow('Confirmed booking rows (DB)', confirmedBookings.length);
    if (scenario === 'payment_expiry_race') printRow('Expired booking rows (DB)', expiredBookingCount);
    printRow('Confirmed seats (DB)', confirmedSeats.length);
    printRow('Duplicate seat assignments (DB)', duplicateBookings, duplicateBookings === 0 ? 'PASS' : 'FAIL');
    printRow('Payment ledger entries (DB)', paymentTransactions.length);
    printRow('Failed HTTP requests', failedRequests);
    for (const [label, passed] of checks) printRow(label, passed, passed ? 'PASS' : 'FAIL');

    if (process.env.LOAD_TEST_RUN_RECOVERY === 'true') {
      const concurrentBalancesVerified = await verifyConcurrentBalanceReads();
      const paymentIdempotencyVerified = await verifyPaymentIdempotency(showId);
      const transactionRollbackVerified = await verifyTransactionRollback(showId);
      const crashRecoveryVerified = await verifyProcessCrashRecovery(showId);
      const transactionalRefundOutboxVerified = await verifyTransactionalRefundOutbox(showId);
      const refundWorkerRecoveryTimes = await verifyRefundWorkerCrashRecovery(showId);
      const refundWorkerCrashRecoveryVerified = Array.isArray(refundWorkerRecoveryTimes)
        && refundWorkerRecoveryTimes.length === 5;
      const recoveryChecks = [
        ['Concurrent ledger balance reads', concurrentBalancesVerified],
        ['Concurrent payment idempotency', paymentIdempotencyVerified],
        ['Injected transaction rollback', transactionRollbackVerified],
        ['Process crash recovery', crashRecoveryVerified],
        ['Transactional refund outbox + rollback', transactionalRefundOutboxVerified],
        ['Refund worker crash recovery (5 kill trials)', refundWorkerCrashRecoveryVerified],
      ];
      for (const [label, passed] of recoveryChecks) printRow(label, passed, passed ? 'PASS' : 'FAIL');
      if (refundWorkerCrashRecoveryVerified) {
        const recoveryRange = [
          Math.min(...refundWorkerRecoveryTimes),
          Math.max(...refundWorkerRecoveryTimes),
        ];
        printRow('Refund recovery median (s)', (median(refundWorkerRecoveryTimes) / 1000).toFixed(2));
        printRow(
          'Refund recovery range (s)',
          `${(recoveryRange[0] / 1000).toFixed(2)}-${(recoveryRange[1] / 1000).toFixed(2)}`,
        );
      }
      checks.push(...recoveryChecks);
    }

    if (checks.some(([, passed]) => !passed)) {
      process.exitCode = 1;
    }
  } finally {
    await closeRedis();
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error('Contention invariant verification failed:', error.message);
  process.exitCode = 1;
});