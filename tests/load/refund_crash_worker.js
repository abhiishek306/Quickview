import { createRequire } from 'node:module';
import RefundOutbox from '../../server/models/RefundOutbox.js';
import { processClaimedRefund } from '../../server/services/refundWorker.js';
import { createMockStripeRefund } from './mock_stripe_refunds.js';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const run = async () => {
  await mongoose.connect(process.env.MONGODB_URI);
  const intent = await RefundOutbox.findById(process.env.REFUND_INTENT_ID);
  if (intent?.state !== 'processing' || !intent.leaseToken) {
    throw new Error('Refund intent was not leased before the worker started.');
  }

  await processClaimedRefund(intent, {
    createRefund: createMockStripeRefund,
    afterRefundCreated: async (refund) => {
      process.send({ refundCreated: refund.id });
      await new Promise(() => {});
    },
  });
};

run().catch(async (error) => {
  if (process.send) process.send({ error: error.message });
  process.exitCode = 1;
  await mongoose.disconnect();
});
