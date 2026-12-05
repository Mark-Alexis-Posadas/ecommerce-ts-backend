const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const ts = require('typescript');
const axios = require('axios');
const { z } = require('zod');
const { randomUUID } = require('node:crypto');

function harness() {
  const states = [],
    refs = [],
    storage = new Map(),
    requests = [],
    navigations = [];
  let cursor = 0,
    refreshes = 0;
  const owner = '507f1f77bcf86cd799439011';
  let cart = {
    _id: owner,
    version: 0,
    checkoutEligible: true,
    items: [{ productId: '507f1f77bcf86cd799439012', quantity: 1, unitPriceCentavos: 1500 }],
  };
  const load = (file, require) => {
    const exports = {};
    vm.runInNewContext(
      ts.transpileModule(
        fs.readFileSync(path.resolve(__dirname, '../../ecommerce-ts/src/' + file), 'utf8'),
        { compilerOptions: { module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } },
      ).outputText,
      {
        exports,
        require,
        crypto: { randomUUID },
        sessionStorage: {
          getItem: (key) => storage.get(key) || null,
          setItem: (key, value) => storage.set(key, value),
          removeItem: (key) => storage.delete(key),
        },
      },
    );
    return exports;
  };
  const schemas = load('validators/checkoutSchema.ts', () => ({ z }));
  const attempts = load('services/checkoutAttempt.ts', (name) =>
    name === 'zod' ? { z } : schemas,
  );
  const react = {
    useState(initial) {
      const index = cursor++;
      if (!(index in states)) states[index] = typeof initial === 'function' ? initial() : initial;
      return [
        states[index],
        (value) => {
          states[index] = typeof value === 'function' ? value(states[index]) : value;
        },
      ];
    },
    useRef(initial) {
      const index = cursor++;
      if (!(index in refs)) refs[index] = { current: initial };
      return refs[index];
    },
  };
  const page = load('pages/CheckoutPage.tsx', (name) => {
    if (name === 'react') return react;
    if (name === 'react/jsx-runtime')
      return { jsx: (type, props) => ({ type, props }), jsxs: (type, props) => ({ type, props }) };
    if (name === 'axios') return axios;
    if (name === 'react-hot-toast') return { default: { success() {}, error() {} } };
    if (name === 'react-router-dom') return { useNavigate: () => (url) => navigations.push(url) };
    if (name.includes('useCart'))
      return {
        useCart: () => ({
          cart,
          cartItems: [],
          subtotalCentavos: 1500,
          checkoutEligible: true,
          loading: false,
          pending: false,
          refreshCart: async () => {
            refreshes++;
          },
        }),
      };
    if (name.includes('useAuth'))
      return { useAuth: () => ({ token: 'test-token', user: { _id: owner } }) };
    if (name.includes('orderService'))
      return {
        createOrder: (request, token, key) =>
          new Promise((resolve, reject) => requests.push({ request, token, key, resolve, reject })),
      };
    if (name.includes('checkoutAttempt')) return attempts;
    if (name.includes('checkoutSchema')) return schemas;
    if (name.includes('cartMoney')) return { formatCentavos: (value) => String(value) };
    if (name.includes('productImage')) return { productPlaceholder: '/placeholder.png' };
    if (name.includes('CartFeedback'))
      return { CartFeedback: 'CartFeedback', CartLineIssues: 'CartLineIssues' };
    throw new Error('Unexpected module: ' + name);
  });
  const render = () => {
    cursor = 0;
    return page.default();
  };
  const nodes = (tree, type) => {
    if (!tree || typeof tree !== 'object') return [];
    if (Array.isArray(tree)) return tree.flatMap((child) => nodes(child, type));
    return [...(tree.type === type ? [tree] : []), ...nodes(tree.props?.children, type)];
  };
  const click = () => nodes(render(), 'button')[0].props.onClick();
  const shipping = {
    firstName: 'Test',
    lastName: 'User',
    address: '123 Test Street',
    city: 'Manila',
    postalCode: '1000',
    phone: '09123456789',
  };
  const fill = () => {
    for (const [field, value] of Object.entries(shipping)) {
      const inputs = nodes(render(), 'input');
      // Match accessible field names rather than depending on React state indexes.
      const labels = {
        firstName: 'Recipient first name',
        lastName: 'Recipient last name',
        address: 'Street address, building and unit',
        city: 'City',
        postalCode: 'Postal code',
        phone: 'Contact phone number',
      };
      const target = inputs.find((node) => node.props['aria-label'] === labels[field]);
      target.props.onChange({ target: { value } });
    }
  };
  return {
    render,
    nodes,
    click,
    fill,
    requests,
    navigations,
    storage,
    refreshes: () => refreshes,
    changeCart: () => {
      cart = { ...cart, version: 1 };
    },
  };
}
test('checkout page requires review, blocks duplicate clicks and retries timed-out requests with the same saved intent', async () => {
  const h = harness();
  h.fill();
  await h.click();
  assert.equal(h.requests.length, 0);
  const submission = h.click();
  await h.click();
  assert.equal(h.requests.length, 1);
  const first = h.requests[0];
  first.reject({ isAxiosError: true, code: 'ECONNABORTED' });
  await submission;
  assert.equal(h.storage.size, 1);
  assert.equal(h.refreshes(), 0);
  const retry = h.click();
  assert.equal(h.requests.length, 2);
  assert.equal(h.requests[1].key, first.key);
  assert.deepEqual(h.requests[1].request, first.request);
  h.requests[1].resolve({ data: { _id: 'confirmed-order' } });
  await retry;
  assert.deepEqual(h.navigations, ['/order-success/confirmed-order']);
  assert.equal(h.storage.size, 0);
  assert.equal(h.refreshes(), 1);
});
test('cart conflicts preserve shipping, refresh prices and require another review before allocating a new attempt', async () => {
  const h = harness();
  h.fill();
  await h.click();
  const submission = h.click();
  h.requests[0].reject({
    isAxiosError: true,
    response: { status: 409, data: { code: 'CART_CHANGED', message: 'Review new prices' } },
  });
  await submission;
  assert.equal(h.storage.size, 0);
  assert.equal(h.refreshes(), 1);
  assert.equal(
    h.nodes(h.render(), 'input').find((node) => node.props['aria-label'] === 'Recipient first name')
      .props.value,
    'Test',
  );
  h.changeCart();
  await h.click();
  assert.equal(h.requests.length, 1);
  const next = h.click();
  assert.equal(h.requests.length, 2);
  assert.notEqual(h.requests[0].key, h.requests[1].key);
  h.requests[1].resolve({ data: { _id: 'new-order' } });
  await next;
});
