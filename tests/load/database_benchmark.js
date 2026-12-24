import { createRequire } from 'node:module';

const require = createRequire(new URL('../../server/package.json', import.meta.url));
const mongoose = require('mongoose');

const percentile = (values, percentileValue) => {
  const sorted = [...values].sort((left, right) => left - right);
  const index = Math.ceil((percentileValue / 100) * sorted.length) - 1;
  return sorted[Math.max(0, index)] || 0;
};

const timeOperation = async (operation) => {
  const startedAt = process.hrtime.bigint();
  await operation();
  return Number(process.hrtime.bigint() - startedAt) / 1e6;
};

const runSamples = async (operation, count) => {
  const samples = [];
  for (let index = 0; index < count; index += 1) {
    samples.push(await timeOperation(operation));
  }
  return samples;
};

const reportRepeatedP95 = (label, beforeRuns, afterRuns) => {
  const before = beforeRuns.map((samples) => percentile(samples, 95));
  const after = afterRuns.map((samples) => percentile(samples, 95));
  const values = (samples) => {
    const sorted = [...samples].sort((left, right) => left - right);
    const middle = Math.floor(sorted.length / 2);
    const median = sorted.length % 2 ? sorted[middle] : (sorted[middle - 1] + sorted[middle]) / 2;
    return `${median.toFixed(2)}ms median, ${Math.min(...samples).toFixed(2)}-${Math.max(...samples).toFixed(2)}ms range`;
  };
  console.log(`${label} p95 across ${before.length} runs:`);
  console.log(`  before indexes: ${values(before)}`);
  console.log(`  after indexes: ${values(after)}`);
};

const mongoUri = process.env.MONGODB_URI;
const showId = process.env.LOAD_TEST_SHOW_ID || '66f000000000000000000001';
if (!mongoUri) throw new Error('MONGODB_URI is required.');

await mongoose.connect(mongoUri);

const Booking = mongoose.connection.collection('bookings');
const benchmarkShowId = new mongoose.Types.ObjectId(showId);

try {
  await Booking.deleteMany({ user: 'database-benchmark' });
  const benchmarkBookings = Array.from({ length: 5000 }, (_, index) => ({
    user: 'database-benchmark',
    show: benchmarkShowId,
    amount: 10,
    bookedSeats: [`Z${(index % 99) + 1}`],
    isPaid: false,
    status: 'PENDING',
    fencingToken: String(index),
    holdExpiresAt: new Date(Date.now() + 300000),
    createdAt: new Date(),
    updatedAt: new Date(),
  }));
  await Booking.insertMany(benchmarkBookings);

  const query = () => Booking.find({
    show: benchmarkShowId,
    status: 'PENDING',
    isPaid: false,
  }).limit(20).toArray();

  const transactionOperation = async () => {
    const session = await mongoose.startSession();
    try {
      await session.withTransaction(async () => {
        await Booking.updateOne(
          { user: 'database-benchmark', status: 'PENDING' },
          { $set: { status: 'CONFIRMED', isPaid: true } },
          { session },
        );
      });
      await session.withTransaction(async () => {
        await Booking.updateOne(
          { user: 'database-benchmark', status: 'CONFIRMED' },
          { $set: { status: 'PENDING', isPaid: false } },
          { session },
        );
      });
    } finally {
      await session.endSession();
    }
  };

  const beforeQueryRuns = [];
  const afterQueryRuns = [];
  const beforeTransactionRuns = [];
  const afterTransactionRuns = [];
  for (let repetition = 0; repetition < 5; repetition += 1) {
    const indexNames = (await Booking.indexes()).map((entry) => entry.name);
    for (const name of indexNames) {
      if (name !== '_id_') await Booking.dropIndex(name);
    }

    await query();
    beforeQueryRuns.push(await runSamples(query, 200));
    beforeTransactionRuns.push(await runSamples(transactionOperation, 30));

    await Booking.createIndex({ show: 1, status: 1, isPaid: 1 });
    await Booking.createIndex({ status: 1, holdExpiresAt: 1 });
    await Booking.createIndex({ user: 1, show: 1, status: 1 });

    await query();
    afterQueryRuns.push(await runSamples(query, 200));
    await transactionOperation();
    afterTransactionRuns.push(await runSamples(transactionOperation, 30));
  }

  reportRepeatedP95('Booking lookup', beforeQueryRuns, afterQueryRuns);
  reportRepeatedP95('Transactional seat commit', beforeTransactionRuns, afterTransactionRuns);
} finally {
  await Booking.deleteMany({ user: 'database-benchmark' });
  await mongoose.disconnect();
}
