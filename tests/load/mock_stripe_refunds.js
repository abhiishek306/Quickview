import { createHash } from 'node:crypto';
import { createRequire } from 'node:module';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

export const createMockStripeRefund = async (intent) => {
  const refunds = mongoose.connection.collection('mock_stripe_refunds');
  const refundId = `re_${createHash('sha256').update(intent.idempotencyKey).digest('hex').slice(0, 24)}`;
  await refunds.updateOne(
    { idempotencyKey: intent.idempotencyKey },
    {
      $setOnInsert: {
        idempotencyKey: intent.idempotencyKey,
        refundId,
        amountMinorUnits: intent.amountMinorUnits,
        status: 'succeeded',
      },
    },
    { upsert: true },
  );
  const refund = await refunds.findOne({ idempotencyKey: intent.idempotencyKey });
  return { id: refund.refundId, amount: refund.amountMinorUnits, status: refund.status };
};
