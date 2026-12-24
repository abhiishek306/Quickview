import { createRequire } from 'node:module';
import Booking from '../../server/models/Booking.js';
import LedgerTransaction from '../../server/models/LedgerTransaction.js';
import { resolveMongoUri } from '../../server/configs/db.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');
const { bookingId, idempotencyKey, showId } = process.env;

const run = async () => {
  await mongoose.connect(resolveMongoUri());
  const session = await mongoose.startSession();
  await session.startTransaction();
  await Booking.create([{
    _id: bookingId,
    user: 'crash-injection',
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

  if (!process.send) {
    throw new Error('Crash injection worker requires an IPC channel.');
  }
  process.send({ ready: true });
  setInterval(() => {}, 1000);
};

run().catch((error) => {
  if (process.send) {
    process.send({ error: error.message });
  }
  console.error(error);
  process.exitCode = 1;
});
