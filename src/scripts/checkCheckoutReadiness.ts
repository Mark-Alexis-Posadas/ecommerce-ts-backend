import 'dotenv/config';
import mongoose from 'mongoose';
import { inspectCheckoutReadiness } from '../services/checkoutReadiness';

async function audit() {
  const uri = process.env.MONGO_URI;
  if (!uri) throw new Error('Configuration unavailable');
  await mongoose.connect(uri, {
    autoIndex: false,
    autoCreate: false,
    serverSelectionTimeoutMS: 7000,
  });
  try {
    const db = mongoose.connection.db;
    if (!db) throw new Error('Database unavailable');
    const ready = await inspectCheckoutReadiness();
    const duplicates = async (
      collection: string,
      match: Record<string, unknown>,
      group: unknown,
    ) => {
      const result = await db
        .collection(collection)
        .aggregate(
          [
            { $match: match },
            { $group: { _id: group, count: { $sum: 1 } } },
            { $match: { count: { $gt: 1 } } },
            { $count: 'groups' },
          ],
          { maxTimeMS: 5000 },
        )
        .toArray();
      return result[0]?.groups ?? 0;
    };
    const cartDuplicateGroups = await duplicates('carts', {}, '$user');
    const orderDuplicateGroups = await duplicates(
      'orders',
      { idempotencyKey: { $type: 'string' } },
      { user: '$user', key: '$idempotencyKey' },
    );
    console.log(
      JSON.stringify({
        ...ready,
        cartDuplicateGroups,
        orderDuplicateGroups,
        note: 'Read-only audit; no data or indexes changed. Real transaction behavior still requires isolated integration tests.',
      }),
    );
    if (!ready.transactions || !ready.indexes || cartDuplicateGroups || orderDuplicateGroups)
      process.exitCode = 2;
  } finally {
    await mongoose.disconnect();
  }
}
audit().catch(() => {
  console.error(
    'Checkout readiness could not be verified. Check configuration and read permissions; no credentials are printed.',
  );
  process.exitCode = 1;
});
