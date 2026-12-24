import mongoose from 'mongoose';

const ledgerEntrySchema = new mongoose.Schema({
  account: {
    type: String,
    enum: ['stripe_clearing', 'ticket_revenue'],
    required: true,
  },
  direction: {
    type: String,
    enum: ['debit', 'credit'],
    required: true,
  },
  amountMinorUnits: {
    type: Number,
    required: true,
    min: 1,
    validate: Number.isSafeInteger,
  },
}, { _id: false });

const ledgerTransactionSchema = new mongoose.Schema({
  idempotencyKey: { type: String, required: true, unique: true },
  bookingId: { type: mongoose.Schema.Types.ObjectId, ref: 'Booking', required: true, index: true },
  kind: { type: String, enum: ['payment', 'refund'], required: true },
  currency: { type: String, required: true, lowercase: true, default: 'usd' },
  externalReference: { type: String },
  entries: {
    type: [ledgerEntrySchema],
    required: true,
    validate: {
      validator(entries) {
        return entries.length === 2
          && entries[0].account !== entries[1].account
          && entries.reduce((total, entry) => (
            total + (entry.direction === 'debit' ? entry.amountMinorUnits : -entry.amountMinorUnits)
          ), 0) === 0;
      },
      message: 'A ledger transaction must contain equal debit and credit entries.',
    },
  },
}, { timestamps: true });

const LedgerTransaction = mongoose.model('LedgerTransaction', ledgerTransactionSchema);

export default LedgerTransaction;
