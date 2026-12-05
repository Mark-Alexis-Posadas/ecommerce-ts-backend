const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');

// Never use MONGO_URI. Operator opt-in is restricted to a new randomly named disposable DB.
const enabled =
  Boolean(process.env.SHOPZONE_TEST_MONGO_URI) &&
  process.env.SHOPZONE_ALLOW_CHECKOUT_INTEGRATION === '1';
test(
  'real replica-set checkout concurrency, duplicate retries and transaction rollback',
  { skip: !enabled },
  async () => {
    require('ts-node/register/transpile-only');
    const mongoose = require('mongoose');
    mongoose.set('autoCreate', false);
    mongoose.set('autoIndex', false);
    const Cart = require('../src/models/cart.model').default;
    const Order = require('../src/models/order.model').default;
    const Product = require('../src/models/product.model').default;
    const { Category } = require('../src/models/category.model');
    const { checkoutRepository } = require('../src/services/checkout.repository');
    const { checkout } = require('../src/services/checkout.service');
    const database = 'shopzone_checkout_test_' + randomUUID().replaceAll('-', '');
    await mongoose.connect(process.env.SHOPZONE_TEST_MONGO_URI, {
      dbName: database,
      autoCreate: false,
      autoIndex: false,
      serverSelectionTimeoutMS: 5000,
    });
    try {
      const hello = await mongoose.connection.db.admin().command({ hello: 1 });
      assert.ok(
        hello.setName || hello.msg === 'isdbgrid',
        'Dedicated test deployment must support transactions',
      );
      for (const model of [Cart, Order, Product, Category]) await model.createCollection();
      await Cart.collection.createIndex({ user: 1 }, { unique: true });
      await Order.collection.createIndex(
        { user: 1, idempotencyKey: 1 },
        { unique: true, partialFilterExpression: { idempotencyKey: { $type: 'string' } } },
      );
      const category = await Category.create({ name: 'Test', slug: 'test' });
      const product = await Product.create({
        title: 'Test product',
        description: 'Test product',
        category: category._id,
        price: 20,
        stock: 1,
        images: ['/test.png'],
      });
      const owners = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
      await Cart.create(
        owners.map((user) => ({
          user,
          items: [{ product: product._id, quantity: 1, price: 999 }],
        })),
      );
      const input = async (owner) => {
        const { cart } = await checkoutRepository.read(String(owner));
        return {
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
            cartId: cart._id,
            version: cart.version,
            items: cart.items.map((line) => ({
              productId: line.productId,
              quantity: line.quantity,
              unitPriceCentavos: line.unitPriceCentavos,
            })),
          },
        };
      };
      const inputs = await Promise.all(owners.map(input));
      const outcomes = await Promise.allSettled(
        owners.map((owner, i) =>
          checkout(String(owner), randomUUID(), inputs[i], checkoutRepository),
        ),
      );
      assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
      assert.equal(await Order.countDocuments(), 1);
      const stock = await Product.findById(product._id).lean();
      assert.equal(stock.stock, 0);
      assert.equal(stock.sold, 1);
      const winner = await Order.findOne().lean();
      const remaining = owners.find((owner) => String(owner) !== String(winner.user));
      await Product.updateOne({ _id: product._id }, { $set: { stock: 1 } });
      const accepted = await input(remaining);
      const failing = {
        ...checkoutRepository,
        insert: async () => {
          throw new Error('Injected isolated rollback failure');
        },
      };
      await assert.rejects(checkout(String(remaining), randomUUID(), accepted, failing));
      assert.equal((await Product.findById(product._id).lean()).stock, 1);
      assert.equal((await Product.findById(product._id).lean()).sold, 1);
      assert.equal((await Cart.findOne({ user: remaining }).lean()).items.length, 1);
      assert.equal(await Order.countDocuments(), 1);
      const key = randomUUID();
      const duplicates = await Promise.all([
        checkout(String(remaining), key, accepted, checkoutRepository),
        checkout(String(remaining), key, accepted, checkoutRepository),
      ]);
      assert.equal(duplicates[0].order._id, duplicates[1].order._id);
      assert.equal(await Order.countDocuments(), 2);
      assert.equal((await Product.findById(product._id).lean()).stock, 0);
    } finally {
      // This exact DB was created by this test; no arbitrary DB or configured application DB is dropped.
      if (mongoose.connection.name === database && database.startsWith('shopzone_checkout_test_'))
        await mongoose.connection.dropDatabase();
      await mongoose.disconnect();
    }
  },
);
