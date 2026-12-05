import { Request, Response } from 'express';
import { isValidObjectId } from 'mongoose';
import Order from '../models/order.model';
import { orderSchema, idempotencyKeySchema } from '../validators/orderValidator';
import { checkout, CheckoutError } from '../services/checkout.service';
import { checkoutRepository } from '../services/checkout.repository';
type AuthRequest = Request;
export const createOrder = async (req: Request, res: Response) => {
  try {
    const parsed = orderSchema.safeParse(req.body);
    const key = idempotencyKeySchema.safeParse(req.get('Idempotency-Key'));
    if (!parsed.success || !key.success)
      return res.status(400).json({
        code: 'INVALID_CHECKOUT',
        message:
          'Provide valid shipping details, an accepted cart and a UUID Idempotency-Key header.',
        errors: !parsed.success
          ? parsed.error.flatten().fieldErrors
          : { idempotencyKey: ['A UUID key is required'] },
      });
    if (!req.user) return res.status(401).json({ message: 'Authentication required' });
    const { order, replayed } = await checkout(
      req.user._id,
      key.data,
      parsed.data,
      checkoutRepository,
    );
    // Persistence metadata is not part of the public order contract.
    const response: Partial<typeof order> = { ...order };
    delete response.checkoutIntentHash;
    delete response.idempotencyKey;
    return res.status(replayed ? 200 : 201).json({ ...response, replayed });
  } catch (error) {
    if (error instanceof CheckoutError)
      return res.status(error.status).json({
        code: error.code,
        message: error.message,
        ...(error.cart ? { cart: error.cart } : {}),
      });
    return res.status(500).json({
      code: 'CHECKOUT_ERROR',
      message: 'Unable to confirm checkout. Retry with the same key and details.',
    });
  }
};
// ✅ GET MY ORDERS
export const getMyOrders = async (req: AuthRequest, res: Response) => {
  try {
    const orders = await Order.find({ user: req.user!._id });
    res.json(orders);
  } catch {
    res.status(500).json({ message: 'Unable to load orders' });
  }
};
// ✅ GET ORDER BY ID
export const getOrderById = async (req: AuthRequest, res: Response) => {
  if (!isValidObjectId(req.params.id)) return res.status(404).json({ message: 'Order not found' });
  try {
    const order = await Order.findOne({ _id: req.params.id, user: req.user!._id }).populate(
      'user',
      'name email',
    );
    if (!order) {
      return res.status(404).json({ message: 'Order not found' });
    }
    res.json(order);
  } catch {
    res.status(500).json({ message: 'Unable to load order' });
  }
};
