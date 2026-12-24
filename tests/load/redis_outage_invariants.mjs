import { createRequire } from 'node:module';
import Booking from '../../server/models/Booking.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const run = async () => {
  const { MONGODB_URI, REDIS_TEST_USER_PREFIX, REDIS_TEST_TRIALS } = process.env;
  if (!MONGODB_URI || !REDIS_TEST_USER_PREFIX || !REDIS_TEST_TRIALS) {
    throw new Error('Mongo URI, Redis test user prefix, and trial count are required.');
  }
  const trials = Number.parseInt(REDIS_TEST_TRIALS, 10);
  if (!Number.isInteger(trials) || trials < 1) throw new Error('REDIS_TEST_TRIALS must be a positive integer.');

  await mongoose.connect(MONGODB_URI);
  try {
    const duringOutages = await Booking.countDocuments({
      user: { $regex: `^${REDIS_TEST_USER_PREFIX}-down-` },
    });
    const recoveredBookings = await Booking.countDocuments({
      user: { $regex: `^${REDIS_TEST_USER_PREFIX}-up-` },
      status: 'PENDING',
    });
    if (duringOutages !== 0 || recoveredBookings !== trials) {
      throw new Error(`Expected 0 outage bookings and ${trials} recovered bookings; found ${duringOutages} and ${recoveredBookings}.`);
    }
    console.log(`Redis outage DB invariants passed: ${duringOutages} bookings during outage, ${recoveredBookings} after recovery.`);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error(`Redis outage invariant test failed: ${error.message}`);
  process.exitCode = 1;
});
