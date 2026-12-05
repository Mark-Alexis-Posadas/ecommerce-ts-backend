import { createHash } from 'node:crypto';
import type { ClientSession } from 'mongoose';
import type { CheckoutInput } from '../validators/orderValidator';
import type { CartResponse, StoredCart } from './cart.service';

export class CheckoutError extends Error {
  constructor(
    public status: number,
    public code: string,
    message: string,
    public cart?: CartResponse,
  ) {
    super(message);
  }
}
export interface OrderItemSnapshot {
  product: string;
  name: string;
  image: string;
  qty: number;
  price: number;
  unitPriceCentavos: number;
  lineTotal: number;
  lineTotalCentavos: number;
}
export interface NewCheckoutOrder {
  user: string;
  orderItems: OrderItemSnapshot[];
  shippingAddress: CheckoutInput['shippingAddress'];
  paymentMethod: 'COD';
  paymentStatus: 'unpaid';
  fulfillmentStatus: 'pending';
  isPaid: false;
  isDelivered: false;
  stockDeducted: true;
  checkoutVersion: 1;
  subtotal: number;
  totalPrice: number;
  subtotalCentavos: number;
  totalCentavos: number;
  idempotencyKey: string;
  checkoutIntentHash: string;
}
export interface PlacedOrder extends NewCheckoutOrder {
  _id: string;
  createdAt: Date;
  updatedAt: Date;
}
export interface CheckoutState {
  stored: StoredCart;
  cart: CartResponse;
}
export interface CheckoutRepository {
  ready(): Promise<boolean>;
  findOrder(user: string, key: string, session?: ClientSession): Promise<PlacedOrder | null>;
  read(user: string, session?: ClientSession): Promise<CheckoutState>;
  transaction<T>(work: (session: ClientSession) => Promise<T>): Promise<T>;
  lockCategories(cart: CartResponse, session: ClientSession): Promise<boolean>;
  deduct(line: CartResponse['items'][number], session: ClientSession): Promise<boolean>;
  insert(order: NewCheckoutOrder, session: ClientSession): Promise<PlacedOrder>;
  clear(cart: StoredCart, session: ClientSession): Promise<boolean>;
}
export function checkoutFingerprint(input: CheckoutInput): string {
  const address = input.shippingAddress;
  return createHash('sha256')
    .update(
      JSON.stringify({
        shippingAddress: {
          firstName: address.firstName,
          lastName: address.lastName,
          address: address.address,
          city: address.city,
          postalCode: address.postalCode,
          phone: address.phone,
        },
        paymentMethod: input.paymentMethod,
        acceptedCart: {
          cartId: input.acceptedCart.cartId,
          version: input.acceptedCart.version,
          items: [...input.acceptedCart.items]
            .sort((a, b) => a.productId.localeCompare(b.productId))
            .map((item) => ({
              productId: item.productId,
              quantity: item.quantity,
              unitPriceCentavos: item.unitPriceCentavos,
            })),
        },
      }),
    )
    .digest('hex');
}
function verifiedCart(state: CheckoutState, input: CheckoutInput): CartResponse {
  const cart = state.cart;
  if (
    !Number.isSafeInteger(cart.version) ||
    cart.version < 0 ||
    cart.version >= Number.MAX_SAFE_INTEGER
  )
    throw new CheckoutError(409, 'INVALID_CART', 'Cart version requires an approved audit.', cart);
  if (!cart.items.length) throw new CheckoutError(409, 'EMPTY_CART', 'Your cart is empty.', cart);
  if (!cart.checkoutEligible) {
    const code = cart.issues.some((issue) => issue.code === 'INSUFFICIENT_STOCK')
      ? 'INSUFFICIENT_STOCK'
      : 'UNAVAILABLE_CART';
    throw new CheckoutError(409, code, 'Review cart availability and quantities.', cart);
  }
  const accepted = input.acceptedCart;
  if (
    cart._id !== accepted.cartId ||
    cart.version !== accepted.version ||
    cart.items.length !== accepted.items.length ||
    new Set(accepted.items.map((i) => i.productId)).size !== accepted.items.length ||
    !cart.items.every((line) =>
      accepted.items.some(
        (item) =>
          item.productId === line.productId &&
          item.quantity === line.quantity &&
          item.unitPriceCentavos === line.unitPriceCentavos,
      ),
    )
  ) {
    throw new CheckoutError(
      409,
      'CART_CHANGED',
      'Cart or prices changed. Review the refreshed cart and submit a new attempt.',
      cart,
    );
  }
  return cart;
}
function reuse(order: PlacedOrder, fingerprint: string) {
  if (order.checkoutIntentHash !== fingerprint)
    throw new CheckoutError(
      409,
      'IDEMPOTENCY_CONFLICT',
      'This key belongs to different checkout details. Retry the original attempt.',
    );
  return { order, replayed: true };
}
export async function checkout(
  user: string,
  key: string,
  input: CheckoutInput,
  repository: CheckoutRepository,
) {
  if (!(await repository.ready()))
    throw new CheckoutError(
      503,
      'CHECKOUT_NOT_READY',
      'Checkout is unavailable until transaction prerequisites and indexes are deployed.',
    );
  const fingerprint = checkoutFingerprint(input);
  const previous = await repository.findOrder(user, key);
  if (previous) return reuse(previous, fingerprint);
  try {
    verifiedCart(await repository.read(user), input);
  } catch (error) {
    // Another identical request may commit between the initial key lookup and preflight read.
    const committed = await repository.findOrder(user, key);
    if (committed) return reuse(committed, fingerprint);
    throw error;
  }
  try {
    let attempts = 0;
    return await repository.transaction(async (session) => {
      // The driver may retry a fully aborted transaction; never retry indefinitely under contention.
      if (++attempts > 3)
        throw new CheckoutError(503, 'CHECKOUT_BUSY', 'Checkout is busy. Retry this same attempt.');
      const existing = await repository.findOrder(user, key, session);
      if (existing) return reuse(existing, fingerprint);
      const state = await repository.read(user, session);
      const cart = verifiedCart(state, input);
      if (!(await repository.lockCategories(cart, session)))
        throw new CheckoutError(
          409,
          'UNAVAILABLE_CART',
          'A category is unavailable. Review your cart.',
          cart,
        );
      const orderItems: OrderItemSnapshot[] = [];
      for (const line of [...cart.items].sort((a, b) => a.productId.localeCompare(b.productId))) {
        if (!line.product || line.unitPriceCentavos === null || line.lineTotalCentavos === null)
          throw new CheckoutError(409, 'INVALID_CART', 'Cart pricing is unavailable.', cart);
        if (!(await repository.deduct(line, session)))
          throw new CheckoutError(
            409,
            'INSUFFICIENT_STOCK',
            'Stock or product details changed. Review your cart.',
            cart,
          );
        orderItems.push({
          product: line.productId,
          name: line.product.title,
          image: line.product.image || line.product.images[0] || '',
          qty: line.quantity,
          price: line.unitPriceCentavos / 100,
          unitPriceCentavos: line.unitPriceCentavos,
          lineTotal: line.lineTotalCentavos / 100,
          lineTotalCentavos: line.lineTotalCentavos,
        });
      }
      const order = await repository.insert(
        {
          user,
          orderItems,
          shippingAddress: { ...input.shippingAddress },
          paymentMethod: 'COD',
          paymentStatus: 'unpaid',
          fulfillmentStatus: 'pending',
          isPaid: false,
          isDelivered: false,
          stockDeducted: true,
          checkoutVersion: 1,
          subtotal: cart.subtotalCentavos / 100,
          totalPrice: cart.subtotalCentavos / 100,
          subtotalCentavos: cart.subtotalCentavos,
          totalCentavos: cart.subtotalCentavos,
          idempotencyKey: key,
          checkoutIntentHash: fingerprint,
        },
        session,
      );
      if (!(await repository.clear(state.stored, session)))
        throw new CheckoutError(
          409,
          'CART_CHANGED',
          'Your cart changed during checkout. Review it before retrying.',
        );
      return { order, replayed: false };
    });
  } catch (error) {
    if (error instanceof CheckoutError) throw error;
    // The commit may have succeeded even if its acknowledgement was lost. Reconcile by unique key.
    try {
      const committed = await repository.findOrder(user, key);
      if (committed) return reuse(committed, fingerprint);
    } catch (reconcileError) {
      if (reconcileError instanceof CheckoutError) throw reconcileError;
    }
    throw new CheckoutError(
      503,
      'CHECKOUT_UNCERTAIN',
      'The order outcome could not be confirmed. Retry with the SAME key and details; do not start another attempt.',
    );
  }
}
