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
      // An order without a delivery type (legacy or pickup) is a retiro
      tipoEntrega: 'retiro',
      direccionEnvio: null,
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

// ---------- deliveries (U7a) ----------

const ADDRESS = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena', indicaciones: 'Piso 2' };

test('a counter sale keeps its previous shape: no delivery, no shipping, total is the lines', async () => {
  setup();

  const venta = await sell();

  assert.equal(venta.entrega, null);
  assert.equal(venta.costoEnvio, 0);
  assert.equal(venta.total, 4600);
});

test('a counter sale para enviar saves a pending delivery with the address and a total that includes the shipping', async () => {
  const { calls } = setup();

  const venta = await sell({ entrega: { direccion: ADDRESS }, costoEnvio: 1500 });

  assert.deepEqual(venta.entrega, { direccion: ADDRESS, estado: 'pendiente' });
  assert.equal(venta.costoEnvio, 1500);
  assert.equal(venta.total, 4600 + 1500);
  // The lines still add up to the total minus the shipping; no stock difference
  assert.equal(venta.lineas.reduce((sum, l) => sum + l.subtotal, 0), venta.total - venta.costoEnvio);
  assert.equal(calls.sell.length, 1);
});

test('a counter sale para enviar without shipping cost charges 0 and rounds a given cost to cents', async () => {
  setup();

  const free = await sell({ entrega: { direccion: ADDRESS } });
  assert.equal(free.costoEnvio, 0);
  assert.equal(free.total, 4600);

  const rounded = await sell({ entrega: { direccion: ADDRESS }, costoEnvio: 1500.456 });
  assert.equal(rounded.costoEnvio, 1500.46);
  assert.equal(rounded.total, 4600 + 1500.46);
});

test('a shipping cost without a delivery is refused before taking a number or stock', async () => {
  const { calls } = setup();

  await assert.rejects(sell({ costoEnvio: 500 }), {
    statusCode: 400,
    code: 'SHIPPING_NOT_APPLICABLE',
    message: 'El costo de envío solo aplica a una venta para enviar',
  });
  assert.equal(calls.counter, 0);
  assert.equal(calls.sell.length, 0);
});

const envioOrder = (overrides = {}) =>
  pendingOrder({ tipoEntrega: 'envio', direccionEnvio: ADDRESS, ...overrides });

test('closing a retiro web order keeps its previous shape: no delivery, no shipping, same total', async () => {
  const { calls } = setupClose();

  const venta = await close();

  const [[[doc]]] = calls.created;
  assert.equal(doc.entrega, null);
  assert.equal(doc.costoEnvio, 0);
  assert.equal(venta.total, 3600);
  assert.equal(calls.updates[0][1].$set.costoEnvio, 0);
});

test('closing an envio web order creates a pending delivery with the order address and the shipping cost', async () => {
  const { calls } = setupClose({ order: envioOrder() });

  const venta = await close({ costoEnvio: 800 });

  const [[filter, update]] = calls.updates;
  // The guard is unchanged: the reservation is consumed exactly once
  assert.deepEqual(filter, { _id: PEDIDO_ID, estado: 'Pendiente', stockReservado: true, venta: null });
  assert.equal(update.$set.estado, 'Completado');
  assert.equal(update.$set.costoEnvio, 800);
  assert.deepEqual(venta.entrega, { direccion: ADDRESS, estado: 'pendiente' });
  assert.equal(venta.costoEnvio, 800);
  assert.equal(venta.total, 3600 + 800);
  assert.equal(calls.sell, 0);
});

test('closing an envio web order without a shipping cost charges 0', async () => {
  setupClose({ order: envioOrder() });

  const venta = await close();

  assert.equal(venta.costoEnvio, 0);
  assert.equal(venta.total, 3600);
  assert.equal(venta.entrega.estado, 'pendiente');
});

test('a shipping cost on a retiro web order is refused before taking a sale number', async () => {
  const { calls } = setupClose();

  await assert.rejects(close({ costoEnvio: 800 }), {
    statusCode: 400,
    code: 'SHIPPING_NOT_APPLICABLE',
    message: 'Este pedido es para retirar: no lleva costo de envío',
  });
  assert.equal(calls.counter, 0);
  assert.equal(calls.updates.length, 0);
});

test('a retiro web order with a shipping cost of 0 closes normally', async () => {
  setupClose();

  const venta = await close({ costoEnvio: 0 });

  assert.equal(venta.entrega, null);
});

test('listWebOrders shows the delivery type and address of an envio order', async () => {
  stub(Pedido, 'find', () => query([envioOrder()]));

  const [order] = await ventaService.listWebOrders(STORE);

  assert.equal(order.tipoEntrega, 'envio');
  assert.deepEqual(order.direccionEnvio, ADDRESS);
});

test('listWebOrders selects the delivery fields', async () => {
  const seen = {};
  stub(Pedido, 'find', () => query([], seen));

  await ventaService.listWebOrders(STORE);

  assert.match(seen.select[0], /tipoEntrega/);
  assert.match(seen.select[0], /direccionEnvio/);
});

// Pending deliveries list and "marcar entregado"

const DELIVERY = {
  _id: '64b7f0c2a1b2c3d4e5f60e01',
  numeroVenta: 12,
  createdAt: new Date('2026-12-09T15:00:00Z'),
  clienteNombre: 'Caro',
  cliente: { _id: MINORISTA._id, phone: '+5493815550000' },
  pedidoOrigen: null,
  lineas: [{ producto: CERA._id, nombre: 'Cera', precioUnitario: 1500, cantidad: 2, subtotal: 3000 }],
  costoEnvio: 500,
  total: 3500,
  medioPago: 'efectivo',
  entrega: { direccion: ADDRESS, estado: 'pendiente', entregadoEn: null, entregadoPor: null },
};

test('listDeliveries returns the pending deliveries of the store, oldest first, with address, phone, lines and amounts', async () => {
  const seen = {};
  const filters = [];
  const populates = [];
  stub(Venta, 'find', (filter) => {
    filters.push(filter);
    const chain = query([DELIVERY, { ...DELIVERY, _id: 'v2', numeroVenta: 13, cliente: null, clienteNombre: null, pedidoOrigen: { numeroPedido: 42, telefono: '+5493815551234' } }], seen);
    chain.populate = (...args) => (populates.push(args), chain);
    return chain;
  });

  const list = await ventaService.listDeliveries(STORE);

  assert.deepEqual(filters, [{ sucursal: STORE._id, 'entrega.estado': 'pendiente' }]);
  assert.deepEqual(seen.sort, [{ createdAt: 1 }]);
  assert.deepEqual(seen.limit, [100]);
  assert.deepEqual(populates.map(([path]) => path).sort(), ['cliente', 'pedidoOrigen']);
  assert.deepEqual(list, [
    {
      _id: DELIVERY._id,
      numeroVenta: 12,
      fecha: DELIVERY.createdAt,
      origen: 'local',
      numeroPedido: null,
      clienteNombre: 'Caro',
      telefono: '+5493815550000',
      direccion: ADDRESS,
      productos: [{ nombre: 'Cera', cantidad: 2 }],
      costoEnvio: 500,
      total: 3500,
      medioPago: 'efectivo',
    },
    {
      _id: 'v2',
      numeroVenta: 13,
      fecha: DELIVERY.createdAt,
      origen: 'web',
      numeroPedido: 42,
      clienteNombre: null,
      telefono: '+5493815551234',
      direccion: ADDRESS,
      productos: [{ nombre: 'Cera', cantidad: 2 }],
      costoEnvio: 500,
      total: 3500,
      medioPago: 'efectivo',
    },
  ]);
});

const markDelivered = (overrides = {}) =>
  ventaService.markDelivered({ sucursal: STORE, vendedor: SELLER, ventaId: DELIVERY._id, ...overrides });

test('markDelivered flips a pending delivery once with a guarded update, recording seller and date', async () => {
  const updates = [];
  stub(Venta, 'findOneAndUpdate', (filter, update, options) => {
    updates.push([filter, update, options]);
    const set = Object.fromEntries(Object.entries(update.$set).map(([key, value]) => [key.replace('entrega.', ''), value]));
    return lean({ ...DELIVERY, entrega: { ...DELIVERY.entrega, ...set } });
  });
  stub(Venta, 'findOne', () => assert.fail('no extra read when the update wins'));

  const before = Date.now();
  const venta = await markDelivered();

  const [[filter, update]] = updates;
  assert.deepEqual(filter, { _id: DELIVERY._id, sucursal: STORE._id, 'entrega.estado': 'pendiente' });
  assert.equal(update.$set['entrega.estado'], 'entregado');
  assert.equal(update.$set['entrega.entregadoPor'], 'Carlos');
  assert.ok(update.$set['entrega.entregadoEn'] instanceof Date);
  assert.ok(update.$set['entrega.entregadoEn'].getTime() >= before);
  assert.deepEqual(Object.keys(update), ['$set']);
  assert.equal(venta.entrega.estado, 'entregado');
});

test('markDelivered on an already delivered sale answers 409 DELIVERY_ALREADY_DONE and writes nothing else', async () => {
  stub(Venta, 'findOneAndUpdate', () => lean(null));
  stub(Venta, 'findOne', (filter) => {
    assert.deepEqual(filter, { _id: DELIVERY._id, sucursal: STORE._id });
    return { select: () => lean({ entrega: { ...DELIVERY.entrega, estado: 'entregado' } }) };
  });

  await assert.rejects(markDelivered(), {
    statusCode: 409,
    code: 'DELIVERY_ALREADY_DONE',
    message: 'Este envío ya se marcó como entregado',
  });
});

test('markDelivered answers 404 for a sale of another store, an unknown one or one that is not a delivery', async () => {
  stub(Venta, 'findOneAndUpdate', () => lean(null));
  for (const found of [null, { entrega: null }, {}]) {
    stub(Venta, 'findOne', () => ({ select: () => lean(found) }));
    await assert.rejects(markDelivered(), { statusCode: 404, code: 'DELIVERY_NOT_FOUND', message: 'Envío no encontrado' });
  }
});
