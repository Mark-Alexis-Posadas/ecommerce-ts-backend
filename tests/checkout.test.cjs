require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { Types } = require('mongoose');
const { checkout, checkoutFingerprint } = require('../src/services/checkout.service');
const { orderSchema, idempotencyKeySchema } = require('../src/validators/orderValidator');
const { serializeCart } = require('../src/services/cart.service');
const { hasCheckoutIndexes } = require('../src/services/checkoutReadiness');
const Order = require('../src/models/order.model').default;

const user = '507f1f77bcf86cd799439011';
const other = '507f1f77bcf86cd799439099';
const productId = '507f1f77bcf86cd799439012';
const categoryId = '507f1f77bcf86cd799439013';
const address = {
  firstName: 'Test',
  lastName: 'Customer',
  address: '123 Test Street',
  city: 'Manila',
  postalCode: '1000',
  phone: '09123456789',
};
const oid = (value) => new Types.ObjectId(value);

// Serialized in-memory transaction double: proves service decisions/rollback, NOT MongoDB isolation.
function harness() {
  let state = {
    product: {
      _id: oid(productId),
      title: 'Original',
      image: '/original.png',
      price: 19.99,
      discount: 0,
      stock: 2,
      category: oid(categoryId),
    },
    active: true,
    sold: 0,
    orders: [],
    carts: new Map(
      [user, other].map((owner) => [
        owner,
        {
          _id: oid(owner),
          user: oid(owner),
          __v: 0,
          items: [{ product: oid(productId), quantity: 1, price: 999 }],
        },
      ]),
    ),
  };
  let staged;
  let tail = Promise.resolve();
  const session = { isolatedTestSession: true };
  const options = {
    ready: true,
    failInsert: false,
    failClear: false,
    ambiguous: false,
    beforeTransaction: null,
    invisibleCommit: false,
  };
  const current = (s) => {
    if (s) assert.equal(s, session);
    return s ? staged : state;
  };
  const copy = (original) => ({
    ...original,
    product: { ...original.product },
    orders: [...original.orders],
    carts: new Map(
      [...original.carts].map(([key, cart]) => [
        key,
        { ...cart, items: cart.items.map((item) => ({ ...item })) },
      ]),
    ),
  });
  const repo = {
    ready: async () => options.ready,
    findOrder: async (owner, key, s) =>
      options.invisibleCommit && !s
        ? null
        : current(s).orders.find((order) => order.user === owner && order.idempotencyKey === key) ||
          null,
    read: async (owner, s) => {
      const currentState = current(s);
      const stored = currentState.carts.get(owner);
      return {
        stored,
        cart: serializeCart(stored, {
          products: currentState.product ? [currentState.product] : [],
          activeCategoryIds: currentState.active ? [categoryId] : [],
        }),
      };
    },
    transaction: async (work) => {
      const previous = tail;
      let unlock;
      tail = new Promise((resolve) => {
        unlock = resolve;
      });
      await previous;
      try {
        options.beforeTransaction?.(state);
        options.beforeTransaction = null;
        staged = copy(state);
        const result = await work(session);
        state = staged;
        if (options.ambiguous) throw new Error('Lost commit acknowledgement');
        return result;
      } finally {
        staged = null;
        unlock();
      }
    },
    lockCategories: async (_cart, s) => current(s).active,
    deduct: async (line, s) => {
      const currentState = current(s);
      if (currentState.product.stock < line.quantity) return false;
      currentState.product.stock -= line.quantity;
      currentState.sold += line.quantity;
      return true;
    },
    insert: async (input, s) => {
      if (options.failInsert) throw new Error('Injected order failure');
      const currentState = current(s);
      if (
        currentState.orders.some(
          (order) => order.user === input.user && order.idempotencyKey === input.idempotencyKey,
        )
      )
        throw { code: 11000 };
      const order = { ...input, _id: randomUUID(), createdAt: new Date(), updatedAt: new Date() };
      currentState.orders.push(order);
      return order;
    },
    clear: async (cart, s) => {
      const currentState = current(s);
      const stored = currentState.carts.get(String(cart.user));
      if (options.failClear || stored.__v !== cart.__v) return false;
      stored.items = [];
      stored.__v++;
      return true;
    },
  };
  return {
    repo,
    options,
    state: () => state,
    async input(owner = user) {
      const { cart } = await repo.read(owner);
      return orderSchema.parse({
        shippingAddress: address,
        paymentMethod: 'COD',
        acceptedCart: {
          cartId: cart._id,
          version: cart.version,
          items: cart.items.map((line) => ({
            productId: line.productId,
            quantity: line.quantity,
            unitPriceCentavos: line.unitPriceCentavos,
          })),
        },
      });
    },
  };
}
const code = (expected) => (error) => error.code === expected;

test('COD checkout snapshots authoritative centavos, deducts stock/sold and clears cart atomically', async () => {
  const h = harness();
  const input = await h.input();
  const result = await checkout(user, randomUUID(), input, h.repo);
  assert.equal(result.replayed, false);
  assert.equal(result.order.totalCentavos, 1999);
  assert.equal(result.order.orderItems[0].lineTotalCentavos, 1999);
  assert.deepEqual(result.order.shippingAddress, address);
  assert.equal(result.order.paymentStatus, 'unpaid');
  assert.equal(result.order.fulfillmentStatus, 'pending');
  assert.equal(result.order.stockDeducted, true);
  assert.equal(h.state().product.stock, 1);
  assert.equal(h.state().sold, 1);
  assert.equal(h.state().carts.get(user).items.length, 0);
  h.state().product.price = 40;
  h.state().product.title = 'Changed';
  assert.equal(result.order.orderItems[0].price, 19.99);
  assert.equal(result.order.orderItems[0].name, 'Original');
});
test('checkout validates COD, shipping, accepted snapshots and UUID keys', async () => {
  const h = harness(),
    input = await h.input();
  for (const paymentMethod of ['CARD', 'GCASH', 'PAYPAL', ''])
    assert.equal(orderSchema.safeParse({ ...input, paymentMethod }).success, false);
  for (const field of Object.keys(address))
    assert.equal(
      orderSchema.safeParse({ ...input, shippingAddress: { ...address, [field]: '' } }).success,
      false,
    );
  assert.equal(orderSchema.safeParse({ ...input, totalPrice: 1 }).success, false);
  assert.equal(
    orderSchema.safeParse({ ...input, acceptedCart: { ...input.acceptedCart, items: [] } }).success,
    false,
  );
  assert.equal(idempotencyKeySchema.safeParse('invalid').success, false);
  assert.equal(
    idempotencyKeySchema.parse('507F1F77-BCF8-4CD7-9943-901100000000'),
    '507f1f77-bcf8-4cd7-9943-901100000000',
  );
});
test('missing prerequisites fail closed before cart/order mutations', async () => {
  const h = harness(),
    input = await h.input();
  h.options.ready = false;
  await assert.rejects(checkout(user, randomUUID(), input, h.repo), code('CHECKOUT_NOT_READY'));
  assert.equal(h.state().sold, 0);
  assert.equal(h.state().orders.length, 0);
});
test('empty carts, missing/archived products, inactive categories and insufficient stock preserve the cart', async () => {
  for (const change of [
    (s) => {
      s.carts.get(user).items = [];
    },
    (s) => {
      s.product = null;
    },
    (s) => {
      s.product.isActive = false;
    },
    (s) => {
      s.active = false;
    },
    (s) => {
      s.product.stock = 0;
    },
  ]) {
    const h = harness(),
      input = await h.input();
    change(h.state());
    await assert.rejects(checkout(user, randomUUID(), input, h.repo));
    assert.equal(h.state().orders.length, 0);
    assert.equal(h.state().sold, 0);
  }
});
test('stale versions, quantities and product price changes require a fresh accepted review', async () => {
  for (const change of [
    (s) => {
      s.carts.get(user).__v++;
    },
    (s) => {
      s.carts.get(user).items[0].quantity = 2;
    },
    (s) => {
      s.product.price++;
    },
  ]) {
    const h = harness(),
      input = await h.input();
    change(h.state());
    await assert.rejects(checkout(user, randomUUID(), input, h.repo), code('CART_CHANGED'));
    assert.equal(h.state().product.stock, 2);
    assert.equal(h.state().carts.get(user).items.length, 1);
  }
});
test('transaction revalidation detects state changed after preflight', async () => {
  const h = harness(),
    input = await h.input();
  h.options.beforeTransaction = (s) => {
    s.product.price++;
  };
  await assert.rejects(checkout(user, randomUUID(), input, h.repo), code('CART_CHANGED'));
  assert.equal(h.state().sold, 0);
});
test('a concurrent commit between the initial key lookup and preflight returns the committed order', async () => {
  const h = harness(),
    input = await h.input(),
    key = randomUUID();
  const committed = (await checkout(user, key, input, h.repo)).order;
  let lookups = 0;
  h.repo.findOrder = async () => (++lookups === 1 ? null : committed);
  const retry = await checkout(user, key, input, h.repo);
  assert.equal(retry.replayed, true);
  assert.equal(h.state().sold, 1);
});
test('failure on a later product rolls back the earlier product deduction', async () => {
  const h = harness();
  const second = { ...h.state().product, _id: oid('507f1f77bcf86cd799439014') };
  h.state().carts.get(user).items.push({ product: second._id, quantity: 1, price: 1 });
  const read = h.repo.read;
  h.repo.read = async (owner, session) => {
    const result = await read(owner, session);
    return {
      stored: result.stored,
      cart: serializeCart(result.stored, {
        products: [h.state().product, second],
        activeCategoryIds: [categoryId],
      }),
    };
  };
  const deduct = h.repo.deduct;
  h.repo.deduct = async (line, session) =>
    line.productId === String(second._id) ? false : deduct(line, session);
  await assert.rejects(
    checkout(user, randomUUID(), await h.input(), h.repo),
    code('INSUFFICIENT_STOCK'),
  );
  assert.equal(h.state().product.stock, 2);
  assert.equal(h.state().sold, 0);
  assert.equal(h.state().orders.length, 0);
});
test('order insertion and cart-CAS failures roll back every staged inventory/order change', async () => {
  for (const failure of ['failInsert', 'failClear']) {
    const h = harness(),
      input = await h.input();
    h.options[failure] = true;
    await assert.rejects(checkout(user, randomUUID(), input, h.repo));
    assert.equal(h.state().product.stock, 2);
    assert.equal(h.state().sold, 0);
    assert.equal(h.state().orders.length, 0);
    assert.equal(h.state().carts.get(user).items.length, 1);
  }
});
test('simultaneous buyers competing for the last item cannot both succeed in the transaction double', async () => {
  const h = harness();
  h.state().product.stock = 1;
  const a = await h.input(user),
    b = await h.input(other);
  const results = await Promise.allSettled([
    checkout(user, randomUUID(), a, h.repo),
    checkout(other, randomUUID(), b, h.repo),
  ]);
  assert.equal(results.filter((result) => result.status === 'fulfilled').length, 1);
  assert.equal(h.state().product.stock, 0);
  assert.equal(h.state().sold, 1);
  assert.equal(h.state().orders.length, 1);
});
test('concurrent duplicate submissions and later retries share one committed order', async () => {
  const h = harness(),
    input = await h.input(),
    key = randomUUID();
  const results = await Promise.all([
    checkout(user, key, input, h.repo),
    checkout(user, key, input, h.repo),
  ]);
  assert.equal(results[0].order._id, results[1].order._id);
  assert.equal(h.state().orders.length, 1);
  assert.equal(h.state().sold, 1);
  const retry = await checkout(user, key, input, h.repo);
  assert.equal(retry.replayed, true);
  await assert.rejects(
    checkout(user, key, { ...input, shippingAddress: { ...address, city: 'Cebu' } }, h.repo),
    code('IDEMPOTENCY_CONFLICT'),
  );
});
test('idempotency keys are scoped to the owner', async () => {
  const h = harness(),
    key = randomUUID();
  await checkout(user, key, await h.input(user), h.repo);
  await checkout(other, key, await h.input(other), h.repo);
  assert.equal(h.state().orders.length, 2);
});
test('lost commit acknowledgements reconcile by key without repeating stock deduction', async () => {
  const h = harness(),
    input = await h.input(),
    key = randomUUID();
  h.options.ambiguous = true;
  const result = await checkout(user, key, input, h.repo);
  assert.equal(result.replayed, true);
  assert.equal(h.state().sold, 1);
  assert.equal(h.state().orders.length, 1);
});
test('unobservable ambiguous commits require the same key and later recover the existing order', async () => {
  const h = harness(),
    input = await h.input(),
    key = randomUUID();
  h.options.ambiguous = true;
  h.options.invisibleCommit = true;
  await assert.rejects(checkout(user, key, input, h.repo), code('CHECKOUT_UNCERTAIN'));
  h.options.invisibleCommit = false;
  const retry = await checkout(user, key, input, h.repo);
  assert.equal(retry.replayed, true);
  assert.equal(h.state().sold, 1);
});
test('100 percent discounts remain zero and never use stored cart prices', async () => {
  const h = harness();
  h.state().product.discount = 100;
  const result = await checkout(user, randomUUID(), await h.input(), h.repo);
  assert.equal(result.order.totalCentavos, 0);
  assert.equal(result.order.orderItems[0].price, 0);
});
test('readiness rejects absent, sparse, partial-user and incorrectly filtered unique indexes', () => {
  const carts = [{ key: { user: 1 }, unique: true }],
    orders = [
      {
        key: { user: 1, idempotencyKey: 1 },
        unique: true,
        partialFilterExpression: { idempotencyKey: { $type: 'string' } },
      },
    ];
  assert.equal(hasCheckoutIndexes(carts, orders), true);
  assert.equal(hasCheckoutIndexes(carts, []), false);
  assert.equal(hasCheckoutIndexes([{ ...carts[0], sparse: true }], orders), false);
  assert.equal(
    hasCheckoutIndexes(
      [{ ...carts[0], partialFilterExpression: { user: { $exists: true } } }],
      orders,
    ),
    false,
  );
  assert.equal(
    hasCheckoutIndexes(carts, [{ ...orders[0], partialFilterExpression: { checkoutVersion: 1 } }]),
    false,
  );
  assert.equal(hasCheckoutIndexes(carts, [{ ...orders[0], unique: false }]), false);
});
test('legacy orders remain readable/valid without checkout metadata and index creation stays disabled', async () => {
  const legacy = Order.hydrate({
    _id: oid(productId),
    user: oid(user),
    orderItems: [{ name: 'Legacy', price: 10, qty: 1 }],
    totalPrice: 10,
    paymentMethod: 'COD',
  });
  await legacy.validate();
  assert.equal(legacy.checkoutVersion, undefined);
  assert.equal(legacy.stockDeducted, undefined);
  assert.equal(Order.schema.options.autoIndex, false);
  assert.equal(Order.schema.options.autoCreate, false);
  const indexes = Order.schema.indexes();
  assert.equal(
    indexes.some(
      ([keys, options]) => keys.user === 1 && keys.idempotencyKey === 1 && options.unique,
    ),
    true,
  );
});
test('new checkout snapshots validate required metadata/totals and remain immutable on hydrated documents', async () => {
  const h = harness(),
    result = await checkout(user, randomUUID(), await h.input(), h.repo);
  const payload = { ...result.order };
  delete payload._id;
  const document = new Order(payload);
  await document.validate();
  const snapshot = Order.hydrate({ ...document.toObject(), _id: oid(productId) });
  snapshot.shippingAddress.firstName = 'Changed';
  snapshot.orderItems[0].price = 999;
  assert.equal(snapshot.shippingAddress.firstName, 'Test');
  assert.equal(snapshot.orderItems[0].price, 19.99);
  const invalid = new Order({ ...payload, totalCentavos: 1 });
  await assert.rejects(invalid.validate());
  const missing = new Order({ checkoutVersion: 1, paymentMethod: 'COD' });
  await assert.rejects(missing.validate());
});
test('fingerprint binds shipping and accepted prices while canonicalizing line order', async () => {
  const h = harness(),
    input = await h.input();
  assert.notEqual(
    checkoutFingerprint(input),
    checkoutFingerprint({ ...input, shippingAddress: { ...address, firstName: 'Different' } }),
  );
  assert.notEqual(
    checkoutFingerprint(input),
    checkoutFingerprint({ ...input, acceptedCart: { ...input.acceptedCart, version: 1 } }),
  );
});
