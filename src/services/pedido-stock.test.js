// Web orders hold stock: creating one reserves it, cancelling gives it back and
// reopening a cancelled one reserves it again, always in one transaction.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Pedido = require('../models/Order');
const Producto = require('../models/Product');
const CartItem = require('../models/Cart');
const inventoryService = require('./inventory.service');
const pedidoService = require('./pedido.service');
const { AppError } = require('../middleware/error.middleware');

const restorers = [];
const stub = (obj, key, impl) => {
  const hadOwn = Object.prototype.hasOwnProperty.call(obj, key);
  const original = obj[key];
  obj[key] = impl;
  restorers.push(() => {
    if (hadOwn) obj[key] = original;
    else delete obj[key];
  });
};

afterEach(() => {
  while (restorers.length) restorers.pop()();
});

const ORDER_ID = '64b7f0c2a1b2c3d4e5f60730';
const USER_ID = '64b7f0c2a1b2c3d4e5f60718';
const CERA_ID = '64b7f0c2a1b2c3d4e5f60721';
const SHAMPOO_ID = '64b7f0c2a1b2c3d4e5f60720';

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
  stub(Pedido, 'startSession', async () => session);
  return session;
};

// Records reserve/release calls; `reserveError` makes reserve fail
const spyInventory = ({ reserveError } = {}) => {
  const calls = [];
  stub(inventoryService, 'reserveMainStock', async (lines, options) => {
    calls.push(['reserve', lines, options]);
    if (reserveError) throw reserveError;
    return [];
  });
  stub(inventoryService, 'releaseMainStock', async (lines, options) => {
    calls.push(['release', lines, options]);
    return [];
  });
  return calls;
};

const LINES = [
  { producto: CERA_ID, nombre: 'Cera', cantidad: 2, precio: 100 },
  { producto: SHAMPOO_ID, nombre: 'Shampoo', cantidad: 1, precio: 50 },
];
const STOCK_LINES = [
  { productId: CERA_ID, nombre: 'Cera', cantidad: 2 },
  { productId: SHAMPOO_ID, nombre: 'Shampoo', cantidad: 1 },
];

// Stubs the order read and the guarded status write inside the transaction
const stubOrder = (order) => {
  const writes = [];
  stub(Pedido, 'findById', (id, projection, options) => ({
    lean: async () => {
      writes.push(['findById', id, options.session]);
      return id === ORDER_ID && order ? { _id: ORDER_ID, numeroPedido: 7, productos: LINES, ...order } : null;
    },
  }));
  stub(Pedido, 'findOneAndUpdate', async (filter, update, options) => {
    writes.push(['findOneAndUpdate', filter, update, options]);
    return { _id: ORDER_ID, ...update.$set };
  });
  return writes;
};

const lastWrite = (writes) => writes.find(([name]) => name === 'findOneAndUpdate');

// ---------- createForUser ----------

const stubCreate = () => {
  const saved = [];
  stub(Producto, 'find', () => ({
    select: () => ({
      lean: async () => [
        { _id: CERA_ID, name: 'Cera', price: 100 },
        { _id: SHAMPOO_ID, name: 'Shampoo', price: 50 },
      ],
    }),
  }));
  stub(Pedido.prototype, 'save', async function save(options) {
    this.numeroPedido = 7;
    saved.push([this, options.session]);
    return this;
  });
  const cartClears = [];
  stub(CartItem, 'updateOne', async (filter, update, options) => {
    cartClears.push(options.session);
  });
  return { saved, cartClears };
};

const PRODUCTOS = [
  { productId: CERA_ID, cantidad: 2 },
  { productId: SHAMPOO_ID, cantidad: 1 },
];

test('createForUser reserves the ordered stock in the same transaction as the order', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  const { saved, cartClears } = stubCreate();

  const pedido = await pedidoService.createForUser({ _id: USER_ID, phone: '+541123456789' }, { productos: PRODUCTOS });

  assert.equal(pedido.stockReservado, true);
  assert.equal(saved[0][1], session);
  // The saved order casts product ids to ObjectId
  const [[kind, lines, options]] = inventory;
  assert.equal(kind, 'reserve');
  assert.deepEqual(lines.map((line) => ({ ...line, productId: String(line.productId) })), STOCK_LINES);
  assert.deepEqual(options, { session, motivo: 'Pedido #7' });
  assert.deepEqual(cartClears, [session]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('createForUser without enough stock creates no order and keeps the cart', async () => {
  const session = fakeSession();
  const outOfStock = new AppError('No hay stock suficiente de: Cera (quedan 1)', 409, 'OUT_OF_STOCK');
  spyInventory({ reserveError: outOfStock });
  const { cartClears } = stubCreate();

  await assert.rejects(
    pedidoService.createForUser({ _id: USER_ID, phone: '+541123456789' }, { productos: PRODUCTOS }),
    (err) => err === outOfStock
  );
  assert.deepEqual(cartClears, []);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

// ---------- changeStatus ----------

test('cancelling a pending order gives its stock back', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Pendiente', stockReservado: true });

  const updated = await pedidoService.changeStatus(ORDER_ID, 'Cancelado');

  assert.deepEqual(inventory, [['release', STOCK_LINES, { session, motivo: 'Pedido #7 cancelado' }]]);
  assert.deepEqual(lastWrite(writes), [
    'findOneAndUpdate',
    { _id: ORDER_ID, estado: 'Pendiente' },
    { $set: { estado: 'Cancelado', stockReservado: false } },
    { new: true, runValidators: true, session },
  ]);
  assert.equal(updated.estado, 'Cancelado');
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('completing a pending order keeps its stock taken', async () => {
  fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Pendiente', stockReservado: true });

  await pedidoService.changeStatus(ORDER_ID, 'Completado');

  assert.deepEqual(inventory, []);
  assert.deepEqual(lastWrite(writes)[2], { $set: { estado: 'Completado', stockReservado: true } });
});

test('cancelling a completed order gives its stock back', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stubOrder({ estado: 'Completado', stockReservado: true });

  await pedidoService.changeStatus(ORDER_ID, 'Cancelado');

  assert.deepEqual(inventory, [['release', STOCK_LINES, { session, motivo: 'Pedido #7 cancelado' }]]);
});

test('reopening a cancelled order reserves its stock again', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Cancelado', stockReservado: false });

  await pedidoService.changeStatus(ORDER_ID, 'Pendiente');

  assert.deepEqual(inventory, [['reserve', STOCK_LINES, { session, motivo: 'Pedido #7 reabierto' }]]);
  assert.deepEqual(lastWrite(writes)[2], { $set: { estado: 'Pendiente', stockReservado: true } });
});

test('reopening a cancelled order without enough stock changes nothing', async () => {
  const session = fakeSession();
  const outOfStock = new AppError('No hay stock suficiente de: Cera (sin stock)', 409, 'OUT_OF_STOCK');
  spyInventory({ reserveError: outOfStock });
  const writes = stubOrder({ estado: 'Cancelado', stockReservado: false });

  await assert.rejects(pedidoService.changeStatus(ORDER_ID, 'Completado'), (err) => err === outOfStock);
  assert.equal(lastWrite(writes), undefined);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

test('an order from before reservations never gives back stock it did not take', async () => {
  fakeSession();
  const inventory = spyInventory();
  // Legacy orders have no stockReservado field
  const writes = stubOrder({ estado: 'Pendiente' });

  await pedidoService.changeStatus(ORDER_ID, 'Cancelado');

  assert.deepEqual(inventory, []);
  assert.deepEqual(lastWrite(writes)[2], { $set: { estado: 'Cancelado', stockReservado: false } });
});

test('a legacy pending order completed stays without a reservation', async () => {
  fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Pendiente' });

  await pedidoService.changeStatus(ORDER_ID, 'Completado');

  assert.deepEqual(inventory, []);
  assert.deepEqual(lastWrite(writes)[2], { $set: { estado: 'Completado', stockReservado: false } });
});

test('legacy lines without a product reference are left out of the stock', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stubOrder({
    estado: 'Pendiente',
    stockReservado: true,
    productos: [{ nombre: 'Viejo', cantidad: 3 }, LINES[0]],
  });

  await pedidoService.changeStatus(ORDER_ID, 'Cancelado');

  assert.deepEqual(inventory, [['release', [STOCK_LINES[0]], { session, motivo: 'Pedido #7 cancelado' }]]);
});

test('onlyIfPending refuses an order that is no longer pending, checked inside the transaction', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Completado', stockReservado: true });

  await assert.rejects(pedidoService.changeStatus(ORDER_ID, 'Cancelado', { onlyIfPending: true }), {
    statusCode: 400,
    code: 'INVALID_STATE',
    message: 'No se puede cancelar un pedido que no está pendiente',
  });
  assert.deepEqual(inventory, []);
  assert.equal(lastWrite(writes), undefined);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

test('changeStatus of a missing order is a 404', async () => {
  fakeSession();
  spyInventory();
  stubOrder(null);

  await assert.rejects(pedidoService.changeStatus(ORDER_ID, 'Cancelado'), {
    statusCode: 404,
    code: 'PEDIDO_NOT_FOUND',
  });
});

test('an order changed by someone else in the meantime is a 409 and nothing is kept', async () => {
  const session = fakeSession();
  spyInventory();
  stubOrder({ estado: 'Pendiente', stockReservado: true });
  stub(Pedido, 'findOneAndUpdate', async () => null);

  await assert.rejects(pedidoService.changeStatus(ORDER_ID, 'Cancelado'), {
    statusCode: 409,
    code: 'ORDER_CHANGED',
  });
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

// ---------- write conflicts (concurrent orders / status changes) ----------

const writeConflict = () =>
  Object.assign(new Error('WriteConflict'), {
    code: 112,
    hasErrorLabel: (label) => label === 'TransientTransactionError',
  });

test('an order that loses a write conflict on the stock is retried in a new transaction', async () => {
  const session = fakeSession();
  const { saved, cartClears } = stubCreate();
  let attempts = 0;
  stub(inventoryService, 'reserveMainStock', async () => {
    attempts += 1;
    if (attempts === 1) throw writeConflict();
    return [];
  });

  const pedido = await pedidoService.createForUser({ _id: USER_ID, phone: '+541123456789' }, { productos: PRODUCTOS });

  assert.equal(attempts, 2);
  assert.equal(saved.length, 2, 'a fresh order document per attempt');
  assert.equal(saved[1][0], pedido);
  assert.deepEqual(cartClears, [session], 'the cart is cleared once, by the attempt that commits');
  assert.deepEqual(session.events, ['start', 'abort', 'end', 'start', 'commit', 'end']);
});

test('the retry of the last unit ends in OUT_OF_STOCK, never in a server error', async () => {
  fakeSession();
  stubCreate();
  const outOfStock = new AppError('No hay stock suficiente de: Cera (sin stock)', 409, 'OUT_OF_STOCK');
  let attempts = 0;
  stub(inventoryService, 'reserveMainStock', async () => {
    attempts += 1;
    throw attempts === 1 ? writeConflict() : outOfStock;
  });

  await assert.rejects(
    pedidoService.createForUser({ _id: USER_ID, phone: '+541123456789' }, { productos: PRODUCTOS }),
    (err) => err === outOfStock
  );
  assert.equal(attempts, 2);
});

test('a status change that loses a write conflict is re-read and applied again', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stubOrder({ estado: 'Pendiente', stockReservado: true });
  let attempts = 0;
  stub(Pedido, 'findOneAndUpdate', async (filter, update) => {
    attempts += 1;
    if (attempts === 1) throw writeConflict();
    return { _id: ORDER_ID, ...update.$set };
  });

  const updated = await pedidoService.changeStatus(ORDER_ID, 'Cancelado');

  assert.equal(updated.estado, 'Cancelado');
  assert.equal(inventory.length, 2, 'the release runs again in the new transaction');
  assert.deepEqual(session.events, ['start', 'abort', 'end', 'start', 'commit', 'end']);
});

test('an order closed at the store keeps its status and stock: any change answers 409 ORDER_CLOSED_AT_STORE', async () => {
  for (const nuevoEstado of ['Cancelado', 'Pendiente', 'Completado']) {
    const session = fakeSession();
    const inventory = spyInventory();
    const writes = stubOrder({ estado: 'Completado', stockReservado: true, venta: '64b7f0c2a1b2c3d4e5f60d01' });

    await assert.rejects(pedidoService.changeStatus(ORDER_ID, nuevoEstado), {
      statusCode: 409,
      code: 'ORDER_CLOSED_AT_STORE',
      message: 'Este pedido se cerró en el local con una venta y ya no se puede cambiar',
    });
    assert.deepEqual(inventory, []);
    assert.equal(lastWrite(writes), undefined);
    assert.deepEqual(session.events, ['start', 'abort', 'end']);
    restorers.splice(0).reverse().forEach((restore) => restore());
  }
});

test('the owner cancelling an order closed at the store gets 409 ORDER_CLOSED_AT_STORE and no stock moves', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  const writes = stubOrder({ estado: 'Completado', stockReservado: true, venta: '64b7f0c2a1b2c3d4e5f60d01' });

  await assert.rejects(pedidoService.changeStatus(ORDER_ID, 'Cancelado', { onlyIfPending: true }), {
    statusCode: 409,
    code: 'ORDER_CLOSED_AT_STORE',
  });
  assert.deepEqual(inventory, []);
  assert.equal(lastWrite(writes), undefined);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});
