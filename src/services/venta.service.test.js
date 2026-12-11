const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../test-helpers/test-env');

const Venta = require('../models/Venta');
const Producto = require('../models/Product');
const Inventario = require('../models/Inventario');
const Counter = require('../models/Counter');
const inventoryService = require('./inventory.service');
const clienteService = require('./pos-cliente.service');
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

const MAYORISTA = { _id: '64b7f0c2a1b2c3d4e5f60b01', name: 'Taller Ana', role: 'mayorista' };
const MINORISTA = { _id: '64b7f0c2a1b2c3d4e5f60b02', name: 'Caro', role: 'minorista' };

test('a sale without client is for consumidor final at retail price', async () => {
  const { calls } = setup();
  stub(clienteService, 'findForSale', async () => assert.fail('no client to look up'));

  await sell();

  const [[doc]] = calls.created[0];
  assert.equal(doc.cliente, null);
  assert.equal(doc.clienteNombre, null);
  assert.equal(doc.lineas[0].precioUnitario, 1500);
});

test('a sale to a mayorista client is priced at the wholesale price where the product has one', async () => {
  const { calls } = setup();
  const lookups = [];
  stub(clienteService, 'findForSale', async (id) => {
    lookups.push(id);
    return MAYORISTA;
  });

  const venta = await sell({ clienteId: MAYORISTA._id });

  assert.deepEqual(lookups, [MAYORISTA._id]);
  assert.equal(venta.cliente, MAYORISTA._id);
  assert.equal(venta.clienteNombre, 'Taller Ana');
  // Cera has a wholesale price; Shampoo has none and keeps the retail one
  assert.deepEqual(venta.lineas.map((l) => l.precioUnitario), [1000, 800]);
  assert.equal(venta.total, 2000 + 1600);
  assert.ok(calls.sell.length === 1);
});

test('a sale to a minorista client pays the retail price', async () => {
  setup();
  stub(clienteService, 'findForSale', async () => MINORISTA);

  const venta = await sell({ clienteId: MINORISTA._id });

  assert.deepEqual(venta.lineas.map((l) => l.precioUnitario), [1500, 800]);
  assert.equal(venta.clienteNombre, 'Caro');
});

test('a sale to an unknown client is refused before taking a number or stock', async () => {
  const { calls } = setup();
  const error = Object.assign(new Error('El cliente no existe o está dado de baja'), { statusCode: 400, code: 'CLIENT_NOT_FOUND' });
  stub(clienteService, 'findForSale', async () => {
    throw error;
  });

  await assert.rejects(sell({ clienteId: MINORISTA._id }), { code: 'CLIENT_NOT_FOUND' });
  assert.equal(calls.counter, 0);
  assert.equal(calls.sell.length, 0);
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

  // precioMayorista lets the screen preview what a mayorista client pays
  assert.deepEqual(catalog, [
    { _id: CERA._id, name: 'Cera', price: 1500, precioMayorista: 1000, capacity: '500ml', stock: 4 },
    { _id: SHAMPOO._id, name: 'Shampoo', price: 800, precioMayorista: undefined, capacity: '1L', stock: 0 },
  ]);
});

// ---------- web orders closed at the store (U6) ----------

const Pedido = require('../models/Order');

const PEDIDO_ID = '64b7f0c2a1b2c3d4e5f60c01';
const BRANCH = { _id: '64b7f0c2a1b2c3d4e5f60802', nombre: 'Sucursal Norte', principal: false };
const pendingOrder = (overrides = {}) => ({
  _id: PEDIDO_ID,
  numeroPedido: 42,
  usuario: { _id: MINORISTA._id, name: 'Caro' },
  telefono: '+5493815551234',
  productos: [
    { producto: CERA._id, nombre: 'Cera', cantidad: 2, precio: 1400 },
    { producto: SHAMPOO._id, nombre: 'Shampoo', cantidad: 1, precio: 800 },
  ],
  total: 3600,
  estado: 'Pendiente',
  stockReservado: true,
  venta: null,
  createdAt: new Date('2026-12-08T10:00:00Z'),
  ...overrides,
});

// Mongoose-like query chain: populate/select/sort/limit/session return it, lean resolves
const query = (value, seen = {}) => {
  const chain = {
    populate: (...args) => ((seen.populate = args), chain),
    select: (...args) => ((seen.select = args), chain),
    sort: (...args) => ((seen.sort = args), chain),
    limit: (...args) => ((seen.limit = args), chain),
    lean: async () => value,
  };
  return chain;
};

/** Stubs the order reads/update, the counter and Venta.create for closeWebOrder */
const setupClose = ({ order = pendingOrder(), updated = true, number = 9 } = {}) => {
  const calls = { updates: [], created: [], counter: 0, sell: 0 };
  stub(Pedido, 'findById', () => query(order));
  stub(Pedido, 'findOneAndUpdate', (filter, update, options) => {
    calls.updates.push([filter, update, options]);
    return query(updated ? { ...order, ...update.$set } : null);
  });
  stub(Counter, 'findOneAndUpdate', () => {
    calls.counter += 1;
    return lean({ _id: 'numeroVenta', seq: number });
  });
  stub(inventoryService, 'sellStock', async () => {
    calls.sell += 1;
    return [];
  });
  stub(inventoryService, 'reserveMainStock', async () => assert.fail('a closed order never takes stock again'));
  stub(Venta, 'create', async (docs, options) => {
    calls.created.push([docs, options]);
    return docs.map((doc) => ({ toObject: () => ({ ...doc }) }));
  });
  const session = fakeSession();
  return { calls, session };
};

const close = (overrides = {}) =>
  ventaService.closeWebOrder({ sucursal: STORE, vendedor: SELLER, pedidoId: PEDIDO_ID, medioPago: 'transferencia', ...overrides });

test('listWebOrders returns the pending orders that hold stock, oldest first, with client, phone, lines and date', async () => {
  const seen = {};
  const filters = [];
  stub(Pedido, 'find', (filter) => {
    filters.push(filter);
    return query([pendingOrder()], seen);
  });

  const list = await ventaService.listWebOrders(STORE);

  assert.deepEqual(filters, [{ estado: 'Pendiente', stockReservado: true }]);
  assert.deepEqual(seen.sort, [{ _id: 1 }]);
  assert.deepEqual(seen.populate, ['usuario', 'name']);
  assert.deepEqual(list, [
    {
      _id: PEDIDO_ID,
      numeroPedido: 42,
      fecha: new Date('2026-12-08T10:00:00Z'),
      clienteNombre: 'Caro',
      telefono: '+5493815551234',
      productos: [
        { nombre: 'Cera', cantidad: 2, precio: 1400 },
        { nombre: 'Shampoo', cantidad: 1, precio: 800 },
      ],
      total: 3600,
    },
  ]);
});

test('listWebOrders is empty for a store that is not the main one (web orders hold stock there)', async () => {
  stub(Pedido, 'find', () => assert.fail('only the main store sees web orders'));

  assert.deepEqual(await ventaService.listWebOrders(BRANCH), []);
});

test('closeWebOrder completes the order and records a linked sale at the order prices, without moving stock', async () => {
  const { calls, session } = setupClose();

  const venta = await close();

  const [[filter, update, options]] = calls.updates;
  assert.deepEqual(filter, { _id: PEDIDO_ID, estado: 'Pendiente', stockReservado: true, venta: null });
  assert.equal(update.$set.estado, 'Completado');
  assert.equal(options.session, session);
  const [[[doc], createOptions]] = calls.created;
  assert.equal(createOptions.session, session);
  assert.equal(String(update.$set.venta), String(doc._id));
  assert.equal(doc.numeroVenta, 9);
  assert.equal(doc.pedidoOrigen, PEDIDO_ID);
  assert.equal(doc.sucursal, STORE._id);
  assert.equal(doc.vendedor, SELLER._id);
  assert.equal(doc.vendedorNombre, 'Carlos');
  assert.equal(doc.cliente, MINORISTA._id);
  assert.equal(doc.clienteNombre, 'Caro');
  assert.equal(doc.medioPago, 'transferencia');
  assert.deepEqual(doc.lineas, [
    { producto: CERA._id, nombre: 'Cera', precioUnitario: 1400, cantidad: 2, subtotal: 2800 },
    { producto: SHAMPOO._id, nombre: 'Shampoo', precioUnitario: 800, cantidad: 1, subtotal: 800 },
  ]);
  assert.equal(doc.total, 3600);
  assert.equal(venta.pedidoOrigen, PEDIDO_ID);
  assert.equal(calls.sell, 0);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('closeWebOrder of an unknown order answers 404 before taking a sale number', async () => {
  const { calls } = setupClose({ order: null });

  await assert.rejects(close(), { statusCode: 404, code: 'PEDIDO_NOT_FOUND' });
  assert.equal(calls.counter, 0);
});

test('closeWebOrder refuses an order that is no longer pending or was already closed, before taking a number', async () => {
  for (const order of [
    pendingOrder({ estado: 'Completado' }),
    pendingOrder({ estado: 'Cancelado', stockReservado: false }),
    pendingOrder({ venta: '64b7f0c2a1b2c3d4e5f60d01' }),
  ]) {
    const { calls } = setupClose({ order });
    await assert.rejects(close(), { statusCode: 409, code: 'ORDER_NOT_PENDING', message: 'Este pedido ya no está pendiente. Recargá la lista' });
    assert.equal(calls.counter, 0);
    restorers.splice(0).reverse().forEach((restore) => restore());
  }
});

test('closeWebOrder refuses a pending order from before stock reservations (nothing to consume)', async () => {
  const { calls } = setupClose({ order: pendingOrder({ stockReservado: false }) });

  await assert.rejects(close(), {
    statusCode: 409,
    code: 'ORDER_NOT_CLOSABLE',
    message: 'Este pedido es anterior a las reservas de stock: cerralo desde el panel de administración',
  });
  assert.equal(calls.counter, 0);
});

test('closeWebOrder loses a race (closed or cancelled meanwhile) with 409 ORDER_CHANGED and saves no sale', async () => {
  const { calls, session } = setupClose({ updated: false });

  await assert.rejects(close(), { statusCode: 409, code: 'ORDER_CHANGED' });
  assert.equal(calls.created.length, 0);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

test('closeWebOrder is refused at a store that is not the main one', async () => {
  const { calls } = setupClose();

  await assert.rejects(close({ sucursal: BRANCH }), { statusCode: 404, code: 'PEDIDO_NOT_FOUND' });
  assert.equal(calls.updates.length, 0);
});
