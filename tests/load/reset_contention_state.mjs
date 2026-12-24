import { createRequire } from 'node:module';
import Booking from '../../server/models/Booking.js';
import LedgerTransaction from '../../server/models/LedgerTransaction.js';
import RefundOutbox from '../../server/models/RefundOutbox.js';
import Show from '../../server/models/Show.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const run = async () => {
  const { MONGODB_URI, LOAD_TEST_SHOW_ID: showId, LOAD_TEST_USER_PREFIX: userPrefix } = process.env;
  if (!MONGODB_URI || !showId || !userPrefix) {
    throw new Error('Mongo URI, test show ID, and run user prefix are required.');
  }
  await mongoose.connect(MONGODB_URI);
  try {
    const bookings = await Booking.find({
      show: showId,
      user: { $regex: `^${userPrefix}-` },
    }).select('_id').lean();
    const bookingIds = bookings.map((booking) => booking._id);
    await Promise.all([
      LedgerTransaction.deleteMany({ bookingId: { $in: bookingIds } }),
      RefundOutbox.deleteMany({ bookingId: { $in: bookingIds } }),
      Booking.deleteMany({ _id: { $in: bookingIds } }),
      Show.updateOne({ _id: showId }, { $set: { occupiedSeats: {} } }),
    ]);
  } finally {
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error(`Contention reset failed: ${error.message}`);
  process.exitCode = 1;
});
