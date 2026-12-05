const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const { z } = require('zod');
const { randomUUID } = require('node:crypto');

function harness() {
  const storage = new Map();
  let generated = 0;
  const schemas = {
    checkoutSchema: z.object({
      firstName: z.string(),
      lastName: z.string(),
      address: z.string(),
      city: z.string(),
      postalCode: z.string(),
      phone: z.string(),
      paymentMethod: z.literal('COD'),
    }),
  };
  const exports = {};
  const source = fs.readFileSync(
    path.resolve(__dirname, '../../ecommerce-ts/src/services/checkoutAttempt.ts'),
    'utf8',
  );
  vm.runInNewContext(
    ts.transpileModule(source, { compilerOptions: { module: ts.ModuleKind.CommonJS } }).outputText,
    {
      exports,
      require: (name) => (name === 'zod' ? { z } : schemas),
      crypto: {
        randomUUID: () => {
          generated++;
          return randomUUID();
        },
      },
      sessionStorage: {
        getItem: (key) => storage.get(key) || null,
        setItem: (key, value) => storage.set(key, value),
        removeItem: (key) => storage.delete(key),
      },
    },
  );
  const request = {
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
      cartId: '507f1f77bcf86cd799439011',
      version: 2,
      items: [{ productId: '507f1f77bcf86cd799439012', quantity: 1, unitPriceCentavos: 1500 }],
    },
  };
  return { api: exports, request, storage, generated: () => generated };
}
test('checkout attempt survives timeout/reload, retains original shipping and never regenerates an unresolved key', () => {
  const h = harness();
  const first = h.api.saveCheckoutAttempt('owner', h.request, 1500);
  const restored = h.api.restoreCheckoutAttempt('owner');
  assert.equal(restored.key, first.key);
  const changed = { ...h.request, shippingAddress: { ...h.request.shippingAddress, city: 'Cebu' } };
  const retry = h.api.saveCheckoutAttempt('owner', changed, 2000);
  assert.equal(retry.key, first.key);
  assert.equal(retry.request.shippingAddress.city, 'Manila');
  assert.equal(h.generated(), 1);
  assert.notEqual(h.api.checkoutReviewSignature(h.request), h.api.checkoutReviewSignature(changed));
  assert.equal(h.api.restoreCheckoutAttempt('another-owner'), null);
  h.api.clearCheckoutAttempt('owner');
  assert.equal(h.api.restoreCheckoutAttempt('owner'), null);
  assert.notEqual(h.api.saveCheckoutAttempt('owner', changed, 2000).key, first.key);
});
test('malformed saved attempts fail closed rather than silently allocating another key', () => {
  const h = harness();
  h.storage.set('shopzone.checkout.owner', '{"key":"bad"}');
  assert.throws(() => h.api.saveCheckoutAttempt('owner', h.request, 1500));
  assert.equal(h.generated(), 0);
});
