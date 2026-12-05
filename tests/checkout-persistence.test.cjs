require('ts-node/register/transpile-only');
const { test } = require('node:test');
const assert = require('node:assert/strict');
const mongoose = require('mongoose');
const Cart = require('../src/models/cart.model').default;
const Product = require('../src/models/product.model').default;
const Order = require('../src/models/order.model').default;
const { Category } = require('../src/models/category.model');
const { checkoutRepository } = require('../src/services/checkout.repository');

test('Mongo checkout writes share one session and enforce stock, category, cart-version and transaction predicates', async () => {
  const session = { isolatedTestSession: true };
  const saved = {
    product: Product.updateOne,
    category: Category.updateOne,
    cart: Cart.updateOne,
    create: Order.create,
    start: mongoose.startSession,
  };
  const calls = [];
  const write = (name) => async (filter, update, options) => {
    assert.equal(options.session, session);
    calls.push({ name, filter, update, options });
    return { matchedCount: 1 };
  };
  Product.updateOne = write('product');
  Category.updateOne = write('category');
  Cart.updateOne = write('cart');
  Order.create = async (inputs, options) => {
    assert.equal(options.session, session);
    calls.push({ name: 'order', inputs });
    return [{ _id: new mongoose.Types.ObjectId(), createdAt: new Date(), updatedAt: new Date() }];
  };
  let ended = false;
  mongoose.startSession = async () => ({
    withTransaction: async (work, options) => {
      assert.equal(options.readConcern.level, 'snapshot');
      assert.equal(options.writeConcern.w, 'majority');
      assert.equal(options.readPreference, 'primary');
      return work();
    },
    endSession: async () => {
      ended = true;
    },
  });
  try {
    const line = {
      productId: '507f1f77bcf86cd799439012',
      quantity: 2,
      product: { category: '507f1f77bcf86cd799439013', price: 15, discount: 0 },
    };
    await checkoutRepository.lockCategories({ items: [line] }, session);
    assert.equal(await checkoutRepository.deduct(line, session), true);
    assert.equal(
      await checkoutRepository.clear({ _id: 'cart', user: 'owner', __v: 4 }, session),
      true,
    );
    await checkoutRepository.insert({ user: 'owner' }, session);
    await checkoutRepository.transaction(async () => true);
    assert.equal(ended, true);
    const stock = calls.find((call) => call.name === 'product');
    assert.deepEqual(stock.filter.stock, { $gte: 2 });
    assert.deepEqual(stock.update.$inc, { stock: -2, sold: 2 });
    assert.deepEqual(stock.filter.isActive, { $ne: false });
    assert.equal(stock.filter.price, 15);
    assert.deepEqual(stock.filter.$and[0], {
      $or: [{ discount: 0 }, { discount: { $exists: false } }],
    });
    const cart = calls.find((call) => call.name === 'cart');
    assert.equal(cart.filter.user, 'owner');
    assert.equal(cart.filter.__v, 4);
    assert.deepEqual(cart.update, { $set: { items: [] }, $inc: { __v: 1 } });
  } finally {
    Product.updateOne = saved.product;
    Category.updateOne = saved.category;
    Cart.updateOne = saved.cart;
    Order.create = saved.create;
    mongoose.startSession = saved.start;
  }
});
