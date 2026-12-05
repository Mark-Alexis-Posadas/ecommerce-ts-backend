import mongoose from 'mongoose';
import Cart from '../models/cart.model';
import Product from '../models/product.model';
import Order from '../models/order.model';
import { Category } from '../models/category.model';
import { serializeCart } from './cart.service';
import type { StoredCart, StockProduct } from './cart.service';
import { CheckoutError } from './checkout.service';
import type { CheckoutRepository, PlacedOrder } from './checkout.service';
import { inspectCheckoutReadiness } from './checkoutReadiness';

export const checkoutRepository: CheckoutRepository = {
  async ready() {
    try {
      const result = await inspectCheckoutReadiness();
      return result.transactions && result.indexes;
    } catch {
      return false;
    }
  },
  async findOrder(user, idempotencyKey, session) {
    const query = Order.findOne({ user, idempotencyKey })
      .select('+idempotencyKey +checkoutIntentHash')
      .session(session ?? null)
      .read('primary');
    if (!session) query.readConcern('majority');
    const order = await query.lean<PlacedOrder>();
    return order ? { ...order, _id: String(order._id), user: String(order.user) } : null;
  },
  async read(user, session) {
    const carts = await Cart.find({ user })
      .limit(2)
      .session(session ?? null)
      .lean<StoredCart[]>();
    if (carts.length > 1)
      throw new CheckoutError(409, 'DUPLICATE_CARTS', 'Multiple carts require an approved audit.');
    if (!carts[0]) throw new CheckoutError(409, 'EMPTY_CART', 'Your cart is empty.');
    const stored = carts[0];
    const ids = stored.items
      .map((item) => String(item.product))
      .filter((id) => /^[a-f\d]{24}$/i.test(id));
    const products = await Product.find({ _id: { $in: ids } })
      .session(session ?? null)
      .lean<StockProduct[]>();
    const categories = await Category.distinct('_id', { isActive: { $ne: false } }).session(
      session ?? null,
    );
    return {
      stored,
      cart: serializeCart(stored, { products, activeCategoryIds: categories.map(String) }),
    };
  },
  async transaction(work) {
    const session = await mongoose.startSession();
    try {
      return await session.withTransaction(() => work(session), {
        readConcern: { level: 'snapshot' },
        writeConcern: { w: 'majority' },
        readPreference: 'primary',
        maxCommitTimeMS: 5000,
        timeoutMS: 20000,
      });
    } finally {
      await session.endSession();
    }
  },
  async lockCategories(cart, session) {
    const ids = [
      ...new Set(
        cart.items
          .map((line) => line.product?.category)
          .filter((id) => id !== null && id !== undefined),
      ),
    ].sort();
    for (const id of ids) {
      const result = await Category.updateOne(
        { _id: id, isActive: { $ne: false } },
        { $inc: { checkoutRevision: 1 } },
        { session },
      );
      if (result.matchedCount !== 1) return false;
    }
    return true;
  },
  async deduct(line, session) {
    const product = line.product;
    if (!product) return false;
    const result = await Product.updateOne(
      {
        _id: line.productId,
        stock: { $gte: line.quantity },
        isActive: { $ne: false },
        $expr: { $eq: [{ $mod: [{ $ifNull: ['$sold', 0] }, 1] }, 0] },
        category: product.category,
        price: product.price,
        $and: [
          product.discount === 0
            ? { $or: [{ discount: 0 }, { discount: { $exists: false } }] }
            : { discount: product.discount },
          {
            $or: [
              { sold: { $exists: false } },
              { sold: { $gte: 0, $lte: Number.MAX_SAFE_INTEGER - line.quantity } },
            ],
          },
        ],
      },
      { $inc: { stock: -line.quantity, sold: line.quantity } },
      { session, runValidators: true },
    );
    return result.matchedCount === 1;
  },
  async insert(input, session) {
    const [order] = await Order.create([input], { session });
    return {
      ...input,
      _id: String(order._id),
      createdAt: order.createdAt,
      updatedAt: order.updatedAt,
    };
  },
  async clear(cart, session) {
    const version = cart.__v ?? 0;
    const result = await Cart.updateOne(
      {
        _id: cart._id,
        user: cart.user,
        ...(version === 0 ? { $or: [{ __v: 0 }, { __v: { $exists: false } }] } : { __v: version }),
      },
      { $set: { items: [] }, $inc: { __v: 1 } },
      { session, runValidators: true },
    );
    return result.matchedCount === 1;
  },
};
