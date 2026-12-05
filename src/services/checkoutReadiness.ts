import mongoose from 'mongoose';

export interface CheckoutIndex {
  key: Record<string, unknown>;
  unique?: boolean;
  sparse?: boolean;
  partialFilterExpression?: Record<string, unknown>;
}
export function hasCheckoutIndexes(carts: CheckoutIndex[], orders: CheckoutIndex[]): boolean {
  const owner = carts.some(
    (index) =>
      index.unique === true &&
      !index.sparse &&
      !index.partialFilterExpression &&
      JSON.stringify(index.key) === '{"user":1}',
  );
  const intent = orders.some((index) => {
    const partial = index.partialFilterExpression;
    const keyFilter = partial?.idempotencyKey;
    const partialSafe =
      !partial ||
      (Object.keys(partial).length === 1 &&
        typeof keyFilter === 'object' &&
        keyFilter !== null &&
        '$type' in keyFilter &&
        keyFilter.$type === 'string' &&
        Object.keys(keyFilter).length === 1);
    return (
      index.unique === true &&
      !index.sparse &&
      partialSafe &&
      JSON.stringify(index.key) === '{"user":1,"idempotencyKey":1}'
    );
  });
  return owner && intent;
}

/** Only read commands. Never create collections/indexes or cache a positive readiness result. */
export async function inspectCheckoutReadiness() {
  const db = mongoose.connection.db;
  if (!db) throw new Error('Database unavailable');
  const hello = await db.admin().command({ hello: 1 });
  const carts = await db.collection('carts').listIndexes().toArray();
  const orders = await db.collection('orders').listIndexes().toArray();
  const transactions = Boolean(
    (hello.setName || hello.msg === 'isdbgrid') &&
    hello.logicalSessionTimeoutMinutes !== undefined &&
    hello.maxWireVersion >= 8,
  );
  return { transactions, indexes: hasCheckoutIndexes(carts, orders) };
}
