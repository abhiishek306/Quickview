import { randomUUID } from 'node:crypto';
import Stripe from 'stripe';
import { env } from '../configs/env.js';
import RefundOutbox from '../models/RefundOutbox.js';
import { logger } from './logger.js';
import { recordBookingRefund } from './ledger.js';

const leaseDurationMs = 30000;
const maxRetryDelayMs = 5 * 60 * 1000;
const stripe = new Stripe(env.STRIPE_SECRET_KEY);

export const claimNextRefund = async ({ intentId } = {}) => {
  const now = new Date();
  const eligibility = {
    $or: [
      { state: 'pending', nextAttemptAt: { $lte: now } },
      { state: 'processing', leaseUntil: { $lte: now } },
    ],
  };
  if (intentId) eligibility._id = intentId;

  return RefundOutbox.findOneAndUpdate(
    eligibility,
    {
      $set: {
        state: 'processing',
        leaseUntil: new Date(now.getTime() + leaseDurationMs),
        leaseToken: randomUUID(),
      },
      $inc: { attempts: 1 },
    },
    { new: true, sort: { nextAttemptAt: 1, createdAt: 1 } },
  );
};

const createStripeRefund = async (intent) => stripe.refunds.create({
  payment_intent: intent.paymentIntentId,
  metadata: {
    bookingId: intent.bookingId.toString(),
    fencingToken: intent.fencingToken,
  },
}, { idempotencyKey: intent.idempotencyKey });

const finalizeRefund = async (intent, refund) => {
  const session = await RefundOutbox.startSession();
  try {
    await session.withTransaction(async () => {
      const current = await RefundOutbox.findById(intent._id).session(session);
      if (current?.state !== 'processing' || current.leaseToken !== intent.leaseToken) {
        return;
      }

      if (refund.status === 'succeeded') {
        await recordBookingRefund({
          bookingId: intent.bookingId,
          refundId: refund.id,
          amountMinorUnits: refund.amount || intent.amountMinorUnits,
          session,
        });
        await RefundOutbox.updateOne(
          { _id: intent._id, state: 'processing', leaseToken: intent.leaseToken },
          {
            $set: {
              state: 'completed',
              stripeRefundId: refund.id,
              leaseUntil: null,
              leaseToken: null,
              lastError: null,
            },
          },
          { session },
        );
      } else if (refund.status === 'pending') {
        await RefundOutbox.updateOne(
          { _id: intent._id, state: 'processing', leaseToken: intent.leaseToken },
          {
            $set: {
              state: 'submitted',
              stripeRefundId: refund.id,
              leaseUntil: null,
              leaseToken: null,
              lastError: null,
            },
          },
          { session },
        );
      } else if (refund.status === 'requires_action') {
        await RefundOutbox.updateOne(
          { _id: intent._id, state: 'processing', leaseToken: intent.leaseToken },
          {
            $set: {
              state: 'submitted',
              stripeRefundId: refund.id,
              leaseUntil: null,
              leaseToken: null,
              lastError: 'Stripe refund requires additional action.',
            },
          },
          { session },
        );
      } else if (refund.status === 'failed' || refund.status === 'canceled') {
        await RefundOutbox.updateOne(
          { _id: intent._id, state: 'processing', leaseToken: intent.leaseToken },
          {
            $set: {
              state: 'failed',
              stripeRefundId: refund.id,
              leaseUntil: null,
              leaseToken: null,
              lastError: `Stripe refund status: ${refund.status}`,
            },
          },
          { session },
        );
        logger.error({
          refundIntentId: intent._id,
          stripeRefundId: refund.id,
          stripeStatus: refund.status,
        }, 'Stripe refund failed; manual intervention required');
      } else {
        throw new Error(`Stripe returned unsupported refund status "${refund.status}".`);
      }
    });
  } finally {
    await session.endSession();
  }
};

const scheduleRetry = async (intent, error) => {
  const delayMs = Math.min(1000 * (2 ** Math.min(intent.attempts - 1, 8)), maxRetryDelayMs);
  await RefundOutbox.updateOne(
    { _id: intent._id, state: 'processing', leaseToken: intent.leaseToken },
    {
      $set: {
        state: 'pending',
        nextAttemptAt: new Date(Date.now() + delayMs),
        leaseUntil: null,
        leaseToken: null,
        lastError: error.message,
      },
    },
  );
};

export const processClaimedRefund = async (
  intent,
  { createRefund = createStripeRefund, afterRefundCreated = async () => {} } = {},
) => {
  if (!intent || intent.state !== 'processing' || !intent.leaseToken) {
    throw new TypeError('A leased refund intent is required.');
  }

  try {
    const refund = await createRefund(intent);
    await afterRefundCreated(refund);
    await finalizeRefund(intent, refund);
  } catch (error) {
    await scheduleRetry(intent, error);
    throw error;
  }
};

export const processRefundBatch = async ({ limit = 10 } = {}) => {
  let processed = 0;
  for (let count = 0; count < limit; count += 1) {
    const intent = await claimNextRefund();
    if (!intent) break;
    try {
      await processClaimedRefund(intent);
    } catch (error) {
      logger.error({ error, refundIntentId: intent._id, attempts: intent.attempts }, 'Refund worker attempt failed');
    }
    processed += 1;
  }
  return { processed };
};

export const startRefundWorker = ({ pollIntervalMs = 500 } = {}) => {
  let stopped = false;
  let activeRun;

  const run = async () => {
    if (activeRun || stopped) return activeRun;
    activeRun = (async () => {
      while (!stopped) {
        const { processed } = await processRefundBatch({ limit: 1 });
        if (processed === 0) break;
      }
    })();

    try {
      await activeRun;
    } finally {
      activeRun = null;
    }
  };

  const timer = setInterval(() => {
    run().catch((error) => logger.error({ error }, 'Refund worker poll failed'));
  }, pollIntervalMs);
  timer.unref();
  run().catch((error) => logger.error({ error }, 'Refund worker startup poll failed'));

  return async () => {
    stopped = true;
    clearInterval(timer);
    await activeRun;
  };
};
