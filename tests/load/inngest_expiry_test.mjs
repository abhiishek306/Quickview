import { createRequire } from 'node:module';
import Booking from '../../server/models/Booking.js';
import Show from '../../server/models/Show.js';
import { getRedisClient, initializeRedis, closeRedis } from '../../server/services/redis.js';
import { getSeatLocks } from '../../server/services/seatLocks.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const run = async () => {
  const { MONGODB_URI, LOAD_TEST_SHOW_ID: showId } = process.env;
  const baseUrl = process.env.INNGEST_TEST_API_URL || 'http://api:3000';
  const ttlMs = Number.parseInt(process.env.LOAD_TEST_HOLD_TTL_MS || '2000', 10);
  if (!MONGODB_URI || !showId || !Number.isInteger(ttlMs) || ttlMs <= 0) {
    throw new Error('Mongo URI, test show ID, and positive test TTL are required.');
  }

  await mongoose.connect(MONGODB_URI);
  await initializeRedis();
  if (!getRedisClient()) throw new Error('Redis connection is required to verify seat-lock release.');
  const seatId = `ZY${Math.floor(Math.random() * 90000) + 10000}`;
  const userId = `inngest-expiry-${Date.now()}`;
  let bookingId;

  try {
    const response = await fetch(`${baseUrl}/api/booking/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-load-test-run': 'true',
        'x-load-test-user': userId,
      },
      body: JSON.stringify({ showId, selectedSeats: [seatId] }),
    });
    const result = await response.json();
    if (response.status !== 200 || !result.bookingId) {
      throw new Error(`Could not create Inngest expiry booking (HTTP ${response.status}).`);
    }

    bookingId = result.bookingId;
    const activeLocks = await getSeatLocks(showId);
    if (!activeLocks.some((lock) => lock.seatId === seatId && lock.userId === userId)) {
      throw new Error('The active Redis seat lock was not returned by the seat-lock lookup.');
    }

    const startedAt = Date.now();
    const deadline = startedAt + Math.max(30000, ttlMs * 10);
    let booking;
    while (Date.now() < deadline) {
      booking = await Booking.findById(bookingId).lean();
      if (booking?.status === 'EXPIRED') break;
      await wait(250);
    }
    if (booking?.status !== 'EXPIRED') {
      throw new Error(`Inngest did not expire the booking within ${deadline - startedAt}ms.`);
    }

    const locks = await getSeatLocks(showId);
    if (locks.some((lock) => lock.seatId === seatId)) {
      throw new Error('Inngest expired the booking but left its Redis seat lock behind.');
    }
    console.log(`Inngest hold timer expired and released the seat in ${Date.now() - startedAt}ms (TTL ${ttlMs}ms).`);
  } finally {
    if (bookingId) {
      await Promise.all([
        Booking.deleteOne({ _id: bookingId }),
        Show.updateOne({ _id: showId }, { $unset: { [`occupiedSeats.${seatId}`]: '' } }),
      ]);
    }
    await closeRedis();
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error(`Inngest expiry test failed: ${error.message}`);
  process.exitCode = 1;
});
