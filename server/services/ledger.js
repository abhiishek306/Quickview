import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import LedgerTransaction from '../models/LedgerTransaction.js';
import RefundOutbox from '../models/RefundOutbox.js';
import { toMinorUnits } from './money.js';

const paymentIdempotencyKey = (bookingId) => `payment:${bookingId}`;

const assertSameTransaction = (transaction, { idempotencyKey, bookingId, amountMinorUnits, kind }) => {
  const expectedEntries = kind === 'payment'
    ? [
      { account: 'stripe_clearing', direction: 'debit' },
      { account: 'ticket_revenue', direction: 'credit' },
    ]
    : [
      { account: 'ticket_revenue', direction: 'debit' },
      { account: 'stripe_clearing', direction: 'credit' },
    ];
  if (
    transaction.bookingId.toString() !== bookingId.toString()
    || transaction.idempotencyKey !== idempotencyKey
    || transaction.kind !== kind
    || transaction.entries.length !== 2
    || transaction.entries.some((entry, index) => (
      entry.account !== expectedEntries[index].account
      || entry.direction !== expectedEntries[index].direction
      || entry.amountMinorUnits !== amountMinorUnits
    ))
  ) {
    throw new Error('Ledger idempotency key was reused with different transaction data.');
  }
};

export const recordBookingPayment = async ({ booking, paymentIntentId, session }) => {
  const bookingId = booking._id.toString();
  const idempotencyKey = paymentIdempotencyKey(bookingId);
  const amountMinorUnits = toMinorUnits(booking.amount);
  const existing = await LedgerTransaction.findOne({ idempotencyKey }).session(session);

  if (existing) {
    assertSameTransaction(existing, { idempotencyKey, bookingId, amountMinorUnits, kind: 'payment' });
    return existing;
  }

  const [transaction] = await LedgerTransaction.create([{
    idempotencyKey,
    bookingId: booking._id,
    kind: 'payment',
    currency: 'usd',
    externalReference: paymentIntentId || booking.paymentIntentId || undefined,
    entries: [
      { account: 'stripe_clearing', direction: 'debit', amountMinorUnits },
      { account: 'ticket_revenue', direction: 'credit', amountMinorUnits },
    ],
  }], { session });

  return transaction;
};

export const recordBookingPaymentAtomically = async ({ booking, paymentIntentId }) => {
  const bookingId = booking._id.toString();
  const idempotencyKey = paymentIdempotencyKey(bookingId);
  const amountMinorUnits = toMinorUnits(booking.amount);
  const session = await mongoose.startSession();
  try {
    await session.withTransaction(async () => {
      await recordBookingPayment({ booking, paymentIntentId, session });
    });
  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }

    const existing = await LedgerTransaction.findOne({ idempotencyKey });
    if (!existing) {
      throw error;
    }
    assertSameTransaction(existing, { idempotencyKey, bookingId, amountMinorUnits, kind: 'payment' });
  } finally {
    await session.endSession();
  }
};

const recordBookingRefundInSession = async ({
  bookingId,
  refundId,
  amountMinorUnits,
  intentIdempotencyKey,
  session,
}) => {
  if (!mongoose.isValidObjectId(bookingId) || !refundId || !Number.isSafeInteger(amountMinorUnits) || amountMinorUnits <= 0) {
    throw new TypeError('A valid booking, refund ID, and positive integer refund amount are required.');
  }

  const idempotencyKey = `refund:${refundId}`;
  const existing = await LedgerTransaction.findOne({ idempotencyKey }).session(session);
  if (existing) {
    assertSameTransaction(existing, { idempotencyKey, bookingId, amountMinorUnits, kind: 'refund' });
    await RefundOutbox.updateOne(
      intentIdempotencyKey
        ? { $or: [{ stripeRefundId: refundId }, { idempotencyKey: intentIdempotencyKey }] }
        : { stripeRefundId: refundId },
      { $set: { state: 'completed', stripeRefundId: refundId, leaseUntil: null, leaseToken: null, lastError: null } },
      { session },
    );
    return existing;
  }

  const booking = await Booking.findById(bookingId).session(session);
  if (!booking) {
    throw new Error(`Cannot record refund for missing booking ${bookingId}.`);
  }
  const lockRefundLedger = await Booking.updateOne(
    { _id: bookingId },
    { $inc: { ledgerRevision: 1 } },
    { session },
  );
  if (lockRefundLedger.matchedCount !== 1) {
    throw new Error(`Cannot serialize refund for missing booking ${bookingId}.`);
  }

  const payment = await LedgerTransaction.findOne({
    bookingId,
    kind: 'payment',
  }).session(session);
  if (!payment || amountMinorUnits > payment.entries[0].amountMinorUnits) {
    throw new Error('Refund amount exceeds the recorded booking payment.');
  }

  const priorRefunds = await LedgerTransaction.aggregate([
    { $match: { bookingId: new mongoose.Types.ObjectId(bookingId), kind: 'refund' } },
    { $unwind: '$entries' },
    { $match: { 'entries.direction': 'debit', 'entries.account': 'ticket_revenue' } },
    { $group: { _id: null, amountMinorUnits: { $sum: '$entries.amountMinorUnits' } } },
  ]).session(session).exec();
  if ((priorRefunds[0]?.amountMinorUnits || 0) + amountMinorUnits > payment.entries[0].amountMinorUnits) {
    throw new Error('Total refunds exceed the recorded booking payment.');
  }

  const [transaction] = await LedgerTransaction.create([{
    idempotencyKey,
    bookingId: booking._id,
    kind: 'refund',
    currency: 'usd',
    externalReference: refundId,
    entries: [
      { account: 'ticket_revenue', direction: 'debit', amountMinorUnits },
      { account: 'stripe_clearing', direction: 'credit', amountMinorUnits },
    ],
  }], { session });
  await RefundOutbox.updateOne(
    intentIdempotencyKey
      ? { $or: [{ stripeRefundId: refundId }, { idempotencyKey: intentIdempotencyKey }] }
      : { stripeRefundId: refundId },
    { $set: { state: 'completed', stripeRefundId: refundId, leaseUntil: null, leaseToken: null, lastError: null } },
    { session },
  );
  return transaction;
};

export const recordBookingRefund = async ({
  bookingId,
  refundId,
  amountMinorUnits,
  intentIdempotencyKey,
  session: existingSession,
}) => {
  if (existingSession) {
    return recordBookingRefundInSession({
      bookingId,
      refundId,
      amountMinorUnits,
      intentIdempotencyKey,
      session: existingSession,
    });
  }

  const session = await mongoose.startSession();
  try {
    let result;
    await session.withTransaction(async () => {
      result = await recordBookingRefundInSession({
        bookingId,
        refundId,
        amountMinorUnits,
        intentIdempotencyKey,
        session,
      });
    });
    return result;
  } catch (error) {
    if (error.code !== 11000) {
      throw error;
    }

    const idempotencyKey = `refund:${refundId}`;
    const existing = await LedgerTransaction.findOne({ idempotencyKey });
    if (!existing) {
      throw error;
    }
    assertSameTransaction(existing, { idempotencyKey, bookingId, amountMinorUnits, kind: 'refund' });
    return existing;
  } finally {
    await session.endSession();
  }
};

export const getLedgerBalances = async () => {
  const balances = await LedgerTransaction.aggregate([
    { $unwind: '$entries' },
    {
      $group: {
        _id: { account: '$entries.account', currency: '$currency' },
        debitMinorUnits: {
          $sum: { $cond: [{ $eq: ['$entries.direction', 'debit'] }, '$entries.amountMinorUnits', 0] },
        },
        creditMinorUnits: {
          $sum: { $cond: [{ $eq: ['$entries.direction', 'credit'] }, '$entries.amountMinorUnits', 0] },
        },
      },
    },
    { $sort: { '_id.currency': 1, '_id.account': 1 } },
  ]).option({ readConcern: { level: 'majority' } }).exec();

  return balances.map(({ _id, debitMinorUnits, creditMinorUnits }) => ({
    account: _id.account,
    currency: _id.currency,
    debitMinorUnits,
    creditMinorUnits,
    balanceMinorUnits: _id.account === 'stripe_clearing'
      ? debitMinorUnits - creditMinorUnits
      : creditMinorUnits - debitMinorUnits,
  }));
};
