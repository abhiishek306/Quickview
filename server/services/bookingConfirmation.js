import mongoose from 'mongoose';
import Booking from '../models/Booking.js';
import Show from '../models/Show.js';
import RefundOutbox from '../models/RefundOutbox.js';
import { releaseSeatLocks, verifySeatLocks } from './seatLocks.js';
import { emitSeatEvent, emitSeatUpdate } from '../socket/socket.js';
import { invalidateCacheByPrefix } from '../middleware/cache.js';
import { logger } from './logger.js';
import { recordBookingPayment } from './ledger.js';
import { toMinorUnits } from './money.js';

class SeatCommitConflict extends Error {}

const sameSeats = (left, right) => {
  const sortedLeft = [...left].sort();
  const sortedRight = [...right].sort();
  return sortedLeft.length === sortedRight.length
    && sortedLeft.every((seat, index) => seat === sortedRight[index]);
};

const publishConfirmedBooking = async ({ showId, seatIds, userId, fencingToken }) => {
  const startedAt = process.hrtime.bigint();
  const releasedSeatIds = await releaseSeatLocks({ showId, seatIds, userId, fencingToken });
  emitSeatEvent({
    showId,
    event: 'seats:booked',
    payload: { seatIds, occupiedSeats: seatIds },
  });
  emitSeatUpdate({
    showId,
    occupiedSeats: Object.keys((await Show.findById(showId).lean())?.occupiedSeats || {}),
  });
  if (releasedSeatIds.length > 0) {
    emitSeatEvent({ showId, event: 'seats:released', payload: { seatIds: releasedSeatIds } });
  }
  await invalidateCacheByPrefix(['booking:seats']);
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
};

const markExpiredConflict = async ({ bookingId, fencingToken, paymentIntentId, refundOnConflict }) => {
  const session = await mongoose.startSession();
  let bookingFencingToken = String(fencingToken);
  let booking;
  try {
    await session.withTransaction(async () => {
      booking = await Booking.findById(bookingId).session(session);
      if (!booking || (booking.status === 'CONFIRMED' && booking.isPaid)) {
        return;
      }

      bookingFencingToken = booking.fencingToken || String(fencingToken);
      const fencingTokenFilter = booking.fencingToken
        ? { fencingToken: booking.fencingToken }
        : { fencingToken: { $exists: false } };
      const update = await Booking.updateOne(
        { _id: bookingId, status: { $ne: 'CONFIRMED' }, ...fencingTokenFilter },
        { $set: { status: 'EXPIRED_CONFLICT', isPaid: false, paymentLink: '' } },
        { session },
      );
      if (update.matchedCount !== 1) {
        return;
      }

      if (paymentIntentId) {
        await recordBookingPayment({ booking, paymentIntentId, session });
      }
      if (refundOnConflict && paymentIntentId) {
        const idempotencyKey = `refund_expired_${bookingId}_${bookingFencingToken}`;
        await RefundOutbox.updateOne(
          { idempotencyKey },
          {
            $setOnInsert: {
              bookingId: booking._id,
              idempotencyKey,
              paymentIntentId,
              fencingToken: bookingFencingToken,
              amountMinorUnits: toMinorUnits(booking.amount),
              state: 'pending',
              nextAttemptAt: new Date(),
            },
          },
          { upsert: true, session },
        );
      }
    });
  } finally {
    await session.endSession();
  }

  const currentBooking = await Booking.findById(bookingId);
  if (!currentBooking) {
    return { status: 'not_found' };
  }
  if (currentBooking?.status === 'CONFIRMED') {
    return { status: 'confirmed', booking: currentBooking };
  }

  const releasedSeatIds = await releaseSeatLocks({
    showId: booking.show,
    seatIds: booking.bookedSeats.map(String),
    userId: booking.user,
    fencingToken: bookingFencingToken,
  });
  if (releasedSeatIds.length > 0) {
    emitSeatEvent({ showId: booking.show, event: 'seats:released', payload: { seatIds: releasedSeatIds } });
  }

  return { status: 'expired_conflict' };
};

export const confirmPaidBooking = async ({
  bookingId,
  userId,
  showId,
  seatIds,
  fencingToken,
  paymentIntentId,
  refundOnConflict = true,
}) => {
  const functionStartedAt = process.hrtime.bigint();
  let databaseTransactionLatencyMs = 0;
  let seatSyncLatencyMs = 0;
  const booking = await Booking.findById(bookingId);
  if (!booking) {
    return { status: 'not_found' };
  }

  if (
    booking.user !== userId
    || booking.show !== showId
    || booking.fencingToken !== String(fencingToken)
    || !sameSeats(booking.bookedSeats.map(String), seatIds.map(String))
  ) {
    logger.warn({
      bookingId,
      userMatches: booking.user === userId,
      showMatches: booking.show === showId,
      fencingTokenMatches: booking.fencingToken === String(fencingToken),
      seatsMatch: sameSeats(booking.bookedSeats.map(String), seatIds.map(String)),
    }, 'Booking confirmation metadata mismatch');
    return markExpiredConflict({ bookingId, fencingToken: String(fencingToken), paymentIntentId, refundOnConflict });
  }

  if (booking.status === 'CONFIRMED' && booking.isPaid) {
    const session = await mongoose.startSession();
    const transactionStartedAt = process.hrtime.bigint();
    try {
      await session.withTransaction(async () => {
        const currentBooking = await Booking.findById(bookingId).session(session);
        if (currentBooking?.status === 'CONFIRMED' && currentBooking.isPaid) {
          await recordBookingPayment({ booking: currentBooking, paymentIntentId, session });
        }
      });
    } finally {
      await session.endSession();
    }
    databaseTransactionLatencyMs = Number(process.hrtime.bigint() - transactionStartedAt) / 1e6;
    seatSyncLatencyMs = await publishConfirmedBooking({ showId, seatIds, userId, fencingToken });
    return {
      status: 'confirmed',
      booking,
      databaseTransactionLatencyMs,
      seatSyncLatencyMs,
      checkoutLatencyMs: Number(process.hrtime.bigint() - functionStartedAt) / 1e6,
    };
  }

  const holdCheck = await verifySeatLocks({ showId, seatIds, userId, fencingToken });
  if (!holdCheck.valid) {
    logger.warn({ bookingId, missingSeatIds: holdCheck.missingSeatIds }, 'Booking seat hold verification failed');
    return markExpiredConflict({ bookingId, fencingToken: String(fencingToken), paymentIntentId, refundOnConflict });
  }

  const session = await mongoose.startSession();
  let alreadyConfirmed = false;
  const transactionStartedAt = process.hrtime.bigint();
  try {
    await session.withTransaction(async () => {
      alreadyConfirmed = false;
      const currentBooking = await Booking.findById(bookingId).session(session);
      if (currentBooking?.status === 'CONFIRMED' && currentBooking.isPaid) {
        alreadyConfirmed = true;
        await recordBookingPayment({ booking: currentBooking, paymentIntentId, session });
        return;
      }

      if (
        !currentBooking
        || currentBooking.status !== 'PENDING'
        || currentBooking.fencingToken !== String(fencingToken)
      ) {
        throw new SeatCommitConflict('Booking is no longer pending.');
      }

      const occupiedSeatFilter = { _id: showId };
      const seatUpdates = {};
      for (const seatId of seatIds) {
        occupiedSeatFilter[`occupiedSeats.${seatId}`] = { $exists: false };
        seatUpdates[`occupiedSeats.${seatId}`] = userId;
      }

      const showUpdate = await Show.updateOne(
        occupiedSeatFilter,
        { $set: seatUpdates },
        { session },
      );
      if (showUpdate.matchedCount !== 1) {
        throw new SeatCommitConflict('One or more seats have already been booked.');
      }

      const bookingUpdate = await Booking.updateOne(
        { _id: bookingId, status: 'PENDING', fencingToken: String(fencingToken) },
        { $set: {
          status: 'CONFIRMED',
          isPaid: true,
          paymentLink: '',
          ...(paymentIntentId ? { paymentIntentId } : {}),
        } },
        { session },
      );
      if (bookingUpdate.matchedCount !== 1) {
        throw new SeatCommitConflict('Booking is no longer pending.');
      }

      const paidBooking = await Booking.findById(bookingId).session(session);
      await recordBookingPayment({ booking: paidBooking, paymentIntentId, session });
    });
  } catch (error) {
    if (error instanceof SeatCommitConflict) {
      logger.warn({ bookingId, reason: error.message }, 'Booking MongoDB seat transaction conflicted');
      const currentBooking = await Booking.findById(bookingId);
      if (currentBooking?.status === 'CONFIRMED' && currentBooking.isPaid) {
        alreadyConfirmed = true;
      } else {
        return markExpiredConflict({ bookingId, fencingToken: String(fencingToken), paymentIntentId, refundOnConflict });
      }
    } else {
      throw error;
    }
  } finally {
    await session.endSession();
  }
  databaseTransactionLatencyMs = Number(process.hrtime.bigint() - transactionStartedAt) / 1e6;

  if (alreadyConfirmed) {
    seatSyncLatencyMs = await publishConfirmedBooking({ showId, seatIds, userId, fencingToken });
    return {
      status: 'confirmed',
      booking: await Booking.findById(bookingId),
      databaseTransactionLatencyMs,
      seatSyncLatencyMs,
      checkoutLatencyMs: Number(process.hrtime.bigint() - functionStartedAt) / 1e6,
    };
  }

  seatSyncLatencyMs = await publishConfirmedBooking({ showId, seatIds, userId, fencingToken });

  return {
    status: 'confirmed',
    booking: await Booking.findById(bookingId),
    databaseTransactionLatencyMs,
    seatSyncLatencyMs,
    checkoutLatencyMs: Number(process.hrtime.bigint() - functionStartedAt) / 1e6,
  };
};