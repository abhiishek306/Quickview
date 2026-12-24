import { randomUUID } from 'node:crypto';
import { createRequire } from 'node:module';
import Booking from '../../server/models/Booking.js';
import LedgerTransaction from '../../server/models/LedgerTransaction.js';
import Show from '../../server/models/Show.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');
const Stripe = require('stripe');

const run = async () => {
  const { STRIPE_SECRET_KEY, STRIPE_WEBHOOK_SECRET, MONGODB_URI } = process.env;
  const showId = process.env.LOAD_TEST_SHOW_ID;
  const baseUrl = process.env.SIGNED_WEBHOOK_TEST_URL || 'http://api:3000';
  if (!STRIPE_SECRET_KEY || !STRIPE_WEBHOOK_SECRET || !MONGODB_URI || !showId) {
    throw new Error('Stripe test keys, Mongo URI, and LOAD_TEST_SHOW_ID are required.');
  }

  const stripe = new Stripe(STRIPE_SECRET_KEY);
  const seatId = `ZZ${Math.floor(Math.random() * 90000) + 10000}`;
  const userId = `signed-webhook-${randomUUID()}`;
  await mongoose.connect(MONGODB_URI);
  let bookingId;

  try {
    const createResponse = await fetch(`${baseUrl}/api/booking/create`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'x-load-test-run': 'true',
        'x-load-test-user': userId,
      },
      body: JSON.stringify({ showId, selectedSeats: [seatId] }),
    });
    const created = await createResponse.json();
    if (createResponse.status !== 200 || !created.bookingId) {
      throw new Error(`Could not create webhook test booking (HTTP ${createResponse.status}).`);
    }

    bookingId = created.bookingId;
    const booking = await Booking.findById(bookingId).lean();
    if (!booking?.fencingToken) throw new Error('Created booking is missing its fencing token.');

    const paymentIntentId = `pi_signed_${randomUUID().replace(/-/g, '')}`;
    const payload = JSON.stringify({
      id: `evt_${randomUUID().replace(/-/g, '')}`,
      object: 'event',
      created: Math.floor(Date.now() / 1000),
      data: {
        object: {
          id: paymentIntentId,
          object: 'payment_intent',
          amount: Math.round(booking.amount * 100),
          currency: 'usd',
          status: 'succeeded',
          metadata: {
            bookingId: booking._id.toString(),
            userId: booking.user,
            showId: booking.show,
            seatIds: booking.bookedSeats.join(','),
            fencingToken: booking.fencingToken,
          },
        },
      },
      livemode: false,
      pending_webhooks: 1,
      type: 'payment_intent.succeeded',
    });
    const signature = stripe.webhooks.generateTestHeaderString({
      payload,
      secret: STRIPE_WEBHOOK_SECRET,
    });
    const webhookResponse = await fetch(`${baseUrl}/api/stripe`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'stripe-signature': signature },
      body: payload,
    });
    if (webhookResponse.status !== 200) {
      throw new Error(`Signed webhook was rejected (HTTP ${webhookResponse.status}).`);
    }

    const [confirmed, paymentCount] = await Promise.all([
      Booking.findOne({ _id: bookingId, status: 'CONFIRMED', isPaid: true }).lean(),
      LedgerTransaction.countDocuments({ bookingId, kind: 'payment' }),
    ]);
    if (!confirmed || paymentCount !== 1) {
      throw new Error('Signed webhook did not produce one confirmed booking and payment ledger entry.');
    }
    console.log('Locally signed Stripe payment_intent.succeeded event: accepted; booking and ledger verified.');
  } finally {
    if (bookingId) {
      await Promise.all([
        Booking.deleteOne({ _id: bookingId }),
        LedgerTransaction.deleteMany({ bookingId }),
        Show.updateOne({ _id: showId }, { $unset: { [`occupiedSeats.${seatId}`]: '' } }),
      ]);
    }
    await mongoose.disconnect();
  }
};

run().catch((error) => {
  console.error(`Signed webhook test failed: ${error.message}`);
  process.exitCode = 1;
});
