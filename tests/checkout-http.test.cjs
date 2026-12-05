require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomBytes, randomUUID } = require('node:crypto');
const jwt = require('jsonwebtoken');
const { Types } = require('mongoose');
process.env.JWT_SECRET = randomBytes(32).toString('hex');
const User = require('../src/models/user.model').default;
const { checkoutRepository: repo } = require('../src/services/checkout.repository');
const { serializeCart } = require('../src/services/cart.service');
const app = require('../src/app').default;
test('checkout HTTP contracts require auth, valid COD/shipping/key, readiness and replay confirmed orders safely', async () => {
  const user = '507f1f77bcf86cd799439011',
    product = '507f1f77bcf86cd799439012',
    category = '507f1f77bcf86cd799439013';
  const stored = {
    _id: new Types.ObjectId(user),
    user: new Types.ObjectId(user),
    __v: 0,
    items: [{ product: new Types.ObjectId(product), quantity: 1, price: 999 }],
  };
  const cart = serializeCart(stored, {
    products: [
      {
        _id: new Types.ObjectId(product),
        title: 'Product',
        price: 10,
        stock: 1,
        category: new Types.ObjectId(category),
        images: ['/product.png'],
      },
    ],
    activeCategoryIds: [category],
  });
  const input = {
    shippingAddress: {
      firstName: 'Test',
      lastName: 'User',
      address: '123 Test Street',
      city: 'Manila',
      postalCode: '1000',
      phone: '09123456789',
    },
    paymentMethod: 'COD',
    acceptedCart: {
      cartId: user,
      version: 0,
      items: [{ productId: product, quantity: 1, unitPriceCentavos: 1000 }],
    },
  };
  const key = randomUUID();
  let order = null,
    writes = 0,
    ready = true;
  User.findById = () => ({
    select: async () => ({ _id: user, name: 'Test', email: 'test@example.test', role: 'customer' }),
  });
  Object.assign(repo, {
    ready: async () => ready,
    findOrder: async (owner, idempotencyKey) =>
      order?.user === owner && order.idempotencyKey === idempotencyKey ? order : null,
    read: async () => ({ stored, cart }),
    transaction: async (work) => work({}),
    lockCategories: async () => true,
    deduct: async () => true,
    insert: async (input) => {
      writes++;
      order = { ...input, _id: product, createdAt: new Date(), updatedAt: new Date() };
      return order;
    },
    clear: async () => true,
  });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((resolve) => server.once('listening', resolve));
  const token = jwt.sign({ id: user }, process.env.JWT_SECRET, { expiresIn: '1h' });
  const request = (body = input, authenticated = true, idempotencyKey = key) =>
    fetch('http://127.0.0.1:' + server.address().port + '/api/orders', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(authenticated ? { Authorization: 'Bearer ' + token } : {}),
        ...(idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
  try {
    assert.equal((await request(input, false)).status, 401);
    assert.equal((await request(input, true, null)).status, 400);
    for (const paymentMethod of ['CARD', 'GCASH'])
      assert.equal((await request({ ...input, paymentMethod })).status, 400);
    assert.equal(
      (await request({ ...input, shippingAddress: { ...input.shippingAddress, phone: 'bad' } }))
        .status,
      400,
    );
    ready = false;
    const blocked = await request();
    assert.equal(blocked.status, 503);
    assert.equal((await blocked.json()).code, 'CHECKOUT_NOT_READY');
    assert.equal(writes, 0);
    ready = true;
    const success = await request();
    assert.equal(success.status, 201);
    const body = await success.json();
    assert.equal(body.totalCentavos, 1000);
    assert.equal(body.idempotencyKey, undefined);
    assert.equal(body.checkoutIntentHash, undefined);
    const retry = await request();
    assert.equal(retry.status, 200);
    assert.equal((await retry.json()).replayed, true);
    assert.equal(writes, 1);
    assert.equal(
      (await request({ ...input, shippingAddress: { ...input.shippingAddress, city: 'Cebu' } }))
        .status,
      409,
    );
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
