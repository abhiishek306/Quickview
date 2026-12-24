import mongoose from 'mongoose';

const refundOutboxSchema = new mongoose.Schema({
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true },
  idempotencyKey: { type: String, required: true, unique: true },
  paymentIntentId: { type: String, required: true },
  fencingToken: { type: String, required: true },
  amountMinorUnits: { type: Number, required: true, min: 1 },
  state: {
    type: String,
    enum: ['pending', 'processing', 'submitted', 'completed', 'failed'],
    default: 'pending',
    required: true,
  },
  attempts: { type: Number, default: 0 },
  nextAttemptAt: { type: Date, default: Date.now },
  leaseUntil: { type: Date },
  leaseToken: { type: String },
  stripeRefundId: { type: String },
  lastError: { type: String },
}, { timestamps: true });

refundOutboxSchema.index({ state: 1, nextAttemptAt: 1, leaseUntil: 1 });
refundOutboxSchema.index({ stripeRefundId: 1 }, { sparse: true });

export default mongoose.model('RefundOutbox', refundOutboxSchema);
