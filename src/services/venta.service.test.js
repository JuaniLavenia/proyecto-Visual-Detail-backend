const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../test-helpers/test-env');

const Venta = require('../models/Venta');
const Producto = require('../models/Product');
const Inventario = require('../models/Inventario');
const Counter = require('../models/Counter');
const inventoryService = require('./inventory.service');
const ventaService = require('./venta.service');

const restorers = [];
const stub = (obj, key, impl) => {
  const original = obj[key];
  obj[key] = impl;
  restorers.push(() => {
    obj[key] = original;
  });
};
afterEach(() => {
  while (restorers.length) restorers.pop()();
});

const STORE = { _id: '64b7f0c2a1b2c3d4e5f60801', nombre: 'Local principal', principal: true };
const SELLER = { _id: '64b7f0c2a1b2c3d4e5f60901', nombre: 'Carlos' };
const CERA = { _id: '64b7f0c2a1b2c3d4e5f60721', name: 'Cera', price: 1500, precioMayorista: 1000, capacity: '500ml' };
const SHAMPOO = { _id: '64b7f0c2a1b2c3d4e5f60720', name: 'Shampoo', price: 800, capacity: '1L' };

const lean = (value) => ({ lean: async () => value });

const fakeSession = () => {
  const events = [];
  const session = {
    events,
    startTransaction: () => events.push('start'),
    inTransaction: () => events.includes('start') && !events.some((e) => e === 'commit' || e === 'abort'),
    commitTransaction: async () => events.push('commit'),
    abortTransaction: async () => events.push('abort'),
    endSession: async () => events.push('end'),
  };
  stub(Venta, 'startSession', async () => session);
  return session;
};

/** Stubs products, the counter, stock and Venta.create; returns what they received */
const setup = ({ products = [CERA, SHAMPOO], sellError, number = 7 } = {}) => {
  const calls = { sell: [], created: [], counter: 0 };
  stub(Producto, 'find', (filter) => {
    const ids = filter._id.$in.map(String);
    return lean(products.filter((p) => ids.includes(String(p._id))));
  });
  stub(Counter, 'findOneAndUpdate', (filter, update, options) => {
    calls.counter += 1;
    assert.equal(filter._id, 'numeroVenta');
    assert.deepEqual(update, { $inc: { seq: 1 } });
    assert.equal(options.upsert, true);
    return lean({ _id: 'numeroVenta', seq: number });
  });
  stub(inventoryService, 'sellStock', async (store, lines, options) => {
    calls.sell.push([store, lines, options]);
    if (sellError) throw sellError;
    return [];
  });
  stub(Venta, 'create', async (docs, options) => {
    calls.created.push([docs, options]);
    return docs.map((doc) => ({ toObject: () => ({ _id: 'venta-1', ...doc }) }));
  });
  const session = fakeSession();
  return { calls, session };
};

const sell = (overrides = {}) =>
  ventaService.create({
    sucursal: STORE,
    vendedor: SELLER,
    lineas: [
      { productId: CERA._id, cantidad: 1 },
      { productId: SHAMPOO._id, cantidad: 2 },
      { productId: CERA._id, cantidad: 1 },
    ],
    medioPago: 'efectivo',
    ...overrides,
  });

test('create prices every line on the server, merges repeated products and records seller and store', async () => {
  const { calls, session } = setup();

  const venta = await sell();

  assert.equal(venta.numeroVenta, 7);
  assert.deepEqual(venta.lineas, [
    { producto: CERA._id, nombre: 'Cera', capacity: '500ml', precioUnitario: 1500, cantidad: 2, subtotal: 3000 },
    { producto: SHAMPOO._id, nombre: 'Shampoo', capacity: '1L', precioUnitario: 800, cantidad: 2, subtotal: 1600 },
  ]);
  assert.equal(venta.total, 4600);
  assert.equal(venta.medioPago, 'efectivo');
  assert.equal(venta.sucursal, STORE._id);
  assert.deepEqual(venta.vendedor, SELLER._id);
  assert.equal(venta.vendedorNombre, 'Carlos');
  assert.equal(venta.cliente, null);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
  assert.equal(calls.created[0][1].session, session);
});

test('create takes the stock at the session store, inside the same transaction, as "Venta #N"', async () => {
  const { calls, session } = setup();

  await sell();

  const [[store, lines, options]] = calls.sell;
  assert.equal(store, STORE);
  assert.deepEqual(lines, [
    { productId: CERA._id, nombre: 'Cera', cantidad: 2 },
    { productId: SHAMPOO._id, nombre: 'Shampoo', cantidad: 2 },
  ]);
  assert.equal(options.session, session);
  assert.equal(options.motivo, 'Venta #7');
});

test('create ignores any price sent by the client', async () => {
  const { calls } = setup();

  await sell({ lineas: [{ productId: CERA._id, cantidad: 1, precioUnitario: 1 }] });

  assert.equal(calls.created[0][0][0].lineas[0].precioUnitario, 1500);
});

test('create refuses an unknown product with 400 PRODUCT_NOT_FOUND before taking a number or stock', async () => {
  const { calls } = setup({ products: [CERA] });

  await assert.rejects(sell(), { statusCode: 400, code: 'PRODUCT_NOT_FOUND' });
  assert.equal(calls.counter, 0);
  assert.equal(calls.sell.length, 0);
});

test('a sale over the stock is refused with the stock error and saves nothing', async () => {
  const error = Object.assign(new Error('No hay stock suficiente de: Cera (quedan 1)'), { statusCode: 409, code: 'OUT_OF_STOCK' });
  const { calls, session } = setup({ sellError: error });

  await assert.rejects(sell(), { code: 'OUT_OF_STOCK', message: 'No hay stock suficiente de: Cera (quedan 1)' });
  assert.equal(calls.created.length, 0);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

test('findForStore only returns a sale of the same store', async () => {
  const filters = [];
  stub(Venta, 'findOne', (filter) => {
    filters.push(filter);
    return lean(null);
  });

  await assert.rejects(ventaService.findForStore('64b7f0c2a1b2c3d4e5f60aaa', STORE._id), {
    statusCode: 404,
    code: 'VENTA_NOT_FOUND',
  });
  assert.deepEqual(filters, [{ _id: '64b7f0c2a1b2c3d4e5f60aaa', sucursal: STORE._id }]);
});

test('listCatalog returns every product with the stock of the store (0 without a row), by name', async () => {
  stub(Producto, 'find', () => ({
    sort: () => lean([CERA, SHAMPOO]),
  }));
  stub(Inventario, 'find', (filter) => {
    assert.deepEqual(filter, { sucursal: STORE._id });
    return lean([{ producto: CERA._id, cantidad: 4 }]);
  });

  const catalog = await ventaService.listCatalog(STORE._id);

  assert.deepEqual(catalog, [
    { _id: CERA._id, name: 'Cera', price: 1500, capacity: '500ml', stock: 4 },
    { _id: SHAMPOO._id, name: 'Shampoo', price: 800, capacity: '1L', stock: 0 },
  ]);
  assert.ok(catalog.every((p) => p.precioMayorista === undefined));
});
