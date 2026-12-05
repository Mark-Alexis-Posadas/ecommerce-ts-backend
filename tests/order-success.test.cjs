const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');

test('confirmation renders real snapshots, zero totals, owner errors and incomplete historical orders', () => {
  let state = { loading: true };
  const exports = {};
  const code = ts.transpileModule(
    fs.readFileSync(
      path.resolve(__dirname, '../../ecommerce-ts/src/pages/OrderSuccessPage.tsx'),
      'utf8',
    ),
    { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
  ).outputText;
  vm.runInNewContext(code, {
    exports,
    require: (name) => {
      if (name === 'react/jsx-runtime')
        return {
          jsx: (type, props) => ({ type, props }),
          jsxs: (type, props) => ({ type, props }),
        };
      if (name === 'react-router-dom')
        return { Link: 'Link', useParams: () => ({ id: 'actual-order' }) };
      if (name.includes('useOrderDetails')) return { useOrderDetails: () => state };
      if (name.includes('cartMoney'))
        return { formatCentavos: (value) => 'PHP ' + (value / 100).toFixed(2) };
      return { productPlaceholder: '/placeholder.png' };
    },
  });
  assert.equal(exports.default().props.role, 'status');
  state = { loading: false, notFound: true, error: 'Missing' };
  assert.match(JSON.stringify(exports.default()), /not found or unavailable/);
  state = {
    loading: false,
    order: {
      _id: 'actual-order',
      createdAt: '2026-11-30',
      orderItems: [{ name: 'Purchased product', qty: 1, price: 0, lineTotalCentavos: 0 }],
      shippingAddress: {
        firstName: 'Test',
        lastName: 'Customer',
        address: '123 Street',
        city: 'Manila',
        postalCode: '1000',
        phone: '09123456789',
      },
      totalCentavos: 0,
      paymentStatus: 'unpaid',
      fulfillmentStatus: 'pending',
    },
  };
  const confirmation = JSON.stringify(exports.default());
  assert.match(confirmation, /actual-order/);
  assert.match(confirmation, /PHP 0.00/);
  assert.match(confirmation, /Test Customer/);
  assert.match(confirmation, /\/orders\/actual-order/);
  assert.doesNotMatch(confirmation, /392184/);
  state = {
    loading: false,
    order: {
      _id: 'legacy-order',
      orderItems: [{ name: 'Legacy', price: 10, qty: 2 }],
      totalPrice: 20,
    },
  };
  const legacy = JSON.stringify(exports.default());
  assert.match(legacy, /₱20.00/);
  assert.match(legacy, /Shipping address unavailable/);
  assert.match(legacy, /Placement date unavailable/);
});
