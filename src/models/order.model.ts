import mongoose from 'mongoose';
const orderSchema = new mongoose.Schema(
  {
    user: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
    },

    orderItems: [
      {
        product: {
          type: mongoose.Schema.Types.ObjectId,
          ref: 'Product',
          immutable: true,
        },
        name: { type: String, immutable: true },
        qty: { type: Number, immutable: true },
        price: { type: Number, immutable: true },
        image: { type: String, immutable: true },
        unitPriceCentavos: {
          type: Number,
          min: 0,
          validate: Number.isSafeInteger,
          immutable: true,
        },
        lineTotalCentavos: {
          type: Number,
          min: 0,
          validate: Number.isSafeInteger,
          immutable: true,
        },
        lineTotal: { type: Number, immutable: true },
      },
    ],

    shippingAddress: {
      firstName: String,
      lastName: String,
      address: String,
      city: String,
      postalCode: String,
      phone: String,
    },

    paymentMethod: {
      type: String,
      default: 'COD',
    },

    totalPrice: Number,
    subtotal: Number,
    subtotalCentavos: { type: Number, min: 0, validate: Number.isSafeInteger },
    totalCentavos: { type: Number, min: 0, validate: Number.isSafeInteger },
    paymentStatus: { type: String, enum: ['unpaid'] },
    fulfillmentStatus: { type: String, enum: ['pending'] },
    stockDeducted: Boolean,
    checkoutVersion: { type: Number, enum: [1] },
    idempotencyKey: { type: String, select: false, immutable: true },
    checkoutIntentHash: { type: String, select: false, immutable: true },

    isPaid: {
      type: Boolean,
      default: false,
    },

    isDelivered: {
      type: Boolean,
      default: false,
    },
  },
  { timestamps: true, autoCreate: false, autoIndex: false },
);

// Legacy documents stay valid and outside this partial unique constraint. Deployment is manual.
orderSchema.index(
  { user: 1, idempotencyKey: 1 },
  {
    unique: true,
    name: 'unique_checkout_intent',
    partialFilterExpression: { idempotencyKey: { $type: 'string' } },
  },
);
orderSchema.eachPath((name, schemaType) => {
  if (
    name.startsWith('shippingAddress.') ||
    [
      'user',
      'orderItems',
      'paymentMethod',
      'totalPrice',
      'subtotal',
      'subtotalCentavos',
      'totalCentavos',
      'checkoutVersion',
      'stockDeducted',
    ].includes(name)
  ) {
    schemaType.options.immutable = true;
    schemaType.immutable(true);
  }
});
orderSchema.pre('validate', function () {
  if (this.checkoutVersion !== 1) return; // Legacy snapshots are not silently migrated.
  if (
    this.paymentMethod !== 'COD' ||
    this.paymentStatus !== 'unpaid' ||
    this.fulfillmentStatus !== 'pending'
  )
    this.invalidate('paymentMethod', 'New checkouts require unpaid, pending COD');
  if (!this.user || !this.idempotencyKey || !this.checkoutIntentHash || this.stockDeducted !== true)
    this.invalidate('checkoutVersion', 'Checkout metadata is required');
  const shipping = this.shippingAddress;
  if (
    !shipping ||
    !shipping.firstName ||
    !shipping.lastName ||
    !shipping.address ||
    !shipping.city ||
    !shipping.postalCode ||
    !shipping.phone
  )
    this.invalidate('shippingAddress', 'Complete shipping snapshot required');
  let total = 0;
  for (const item of this.orderItems) {
    const unit = item.unitPriceCentavos;
    const quantity = item.qty;
    const line = item.lineTotalCentavos;
    if (
      !item.product ||
      !item.name ||
      typeof quantity !== 'number' ||
      !Number.isSafeInteger(quantity) ||
      quantity < 1 ||
      typeof unit !== 'number' ||
      !Number.isSafeInteger(unit) ||
      unit < 0 ||
      typeof line !== 'number' ||
      !Number.isSafeInteger(line) ||
      line !== unit * quantity ||
      item.price !== unit / 100 ||
      item.lineTotal !== line / 100
    )
      this.invalidate('orderItems', 'Invalid monetary or item snapshot');
    total += line ?? 0;
  }
  if (
    !this.orderItems.length ||
    !Number.isSafeInteger(total) ||
    total !== this.subtotalCentavos ||
    total !== this.totalCentavos ||
    this.totalPrice !== total / 100 ||
    this.subtotal !== total / 100
  )
    this.invalidate('totalCentavos', 'Invalid checkout totals');
});

export default mongoose.model('Order', orderSchema);
