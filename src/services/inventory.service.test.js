// Stock per store: Inventario is the source of truth, every change is recorded
// in MovimientoStock, and Product.stock mirrors the main store.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Producto = require('../models/Product');
const Sucursal = require('../models/Sucursal');
const Inventario = require('../models/Inventario');
const MovimientoStock = require('../models/MovimientoStock');
const inventoryService = require('./inventory.service');
const { reserveMainStock, releaseMainStock } = inventoryService;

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

const SESSION = { id: 'session' };
const MAIN = { _id: 'main', nombre: 'Local principal', principal: true };

// Stubs every model call and records it with its session
const setup = (stored = [], { mainStore = MAIN } = {}) => {
  const calls = [];
  stub(Sucursal, 'findOne', (filter, projection, options) => ({
    lean: async () => {
      calls.push(['Sucursal.findOne', filter, options.session]);
      return mainStore;
    },
  }));
  stub(Sucursal, 'findOneAndUpdate', (filter, update, options) => ({
    lean: async () => {
      calls.push(['Sucursal.findOneAndUpdate', filter, update, options]);
      return MAIN;
    },
  }));
  stub(Inventario, 'find', (filter, projection, options) => ({
    lean: async () => {
      calls.push(['Inventario.find', filter, options.session]);
      return stored;
    },
  }));
  stub(Inventario, 'bulkWrite', async (ops, options) => {
    calls.push(['Inventario.bulkWrite', ops, options.session]);
  });
  stub(Inventario, 'deleteMany', async (filter, options) => {
    calls.push(['Inventario.deleteMany', filter, options.session]);
  });
  stub(MovimientoStock, 'insertMany', async (docs, options) => {
    calls.push(['MovimientoStock.insertMany', docs, options.session]);
  });
  stub(Producto, 'bulkWrite', async (ops, options) => {
    calls.push(['Producto.bulkWrite', ops, options.session]);
  });
  return calls;
};

test('getMainStore only reads an existing main store, so concurrent orders never conflict on it', async () => {
  const calls = setup();

  const store = await inventoryService.getMainStore(SESSION);

  assert.equal(store, MAIN);
  assert.deepEqual(calls, [['Sucursal.findOne', { principal: true }, SESSION]]);
});

test('getMainStore creates "Local principal" only when no main store exists', async () => {
  const calls = setup([], { mainStore: null });

  const store = await inventoryService.getMainStore(SESSION);

  assert.equal(store, MAIN);
  assert.deepEqual(calls, [
    ['Sucursal.findOne', { principal: true }, SESSION],
    [
      'Sucursal.findOneAndUpdate',
      { principal: true },
      { $setOnInsert: { nombre: 'Local principal', principal: true, activa: true } },
      { upsert: true, new: true, session: SESSION },
    ],
  ]);
});

test('setMainStock sets the stock, records each change and mirrors Product.stock', async () => {
  const calls = setup([
    { producto: 'p1', cantidad: 5 },
    { producto: 'p2', cantidad: 7 },
  ]);

  const movements = await inventoryService.setMainStock(
    [
      { productId: 'p1', cantidad: 8 },
      { productId: 'p2', cantidad: 7 },
      { productId: 'p3', cantidad: 4 },
    ],
    { session: SESSION, motivo: 'Edición de producto' }
  );

  const expectedMovements = [
    { producto: 'p1', sucursal: 'main', tipo: 'ajuste', cantidad: 3, saldo: 8, motivo: 'Edición de producto' },
    { producto: 'p3', sucursal: 'main', tipo: 'ajuste', cantidad: 4, saldo: 4, motivo: 'Edición de producto' },
  ];
  assert.deepEqual(movements, expectedMovements);
  assert.deepEqual(calls.slice(1), [
    ['Inventario.find', { sucursal: 'main', producto: { $in: ['p1', 'p2', 'p3'] } }, SESSION],
    [
      'Inventario.bulkWrite',
      ['p1', 'p2', 'p3'].map((producto, i) => ({
        updateOne: {
          filter: { producto, sucursal: 'main' },
          update: { $set: { cantidad: [8, 7, 4][i] } },
          upsert: true,
        },
      })),
      SESSION,
    ],
    ['MovimientoStock.insertMany', expectedMovements, SESSION],
    [
      'Producto.bulkWrite',
      ['p1', 'p2', 'p3'].map((_id, i) => ({
        updateOne: { filter: { _id }, update: { $set: { stock: [8, 7, 4][i] } } },
      })),
      SESSION,
    ],
  ]);
});

test('setMainStock records a decrease as a negative change', async () => {
  setup([{ producto: 'p1', cantidad: 10 }]);

  const movements = await inventoryService.setMainStock([{ productId: 'p1', cantidad: 2 }], {
    session: SESSION,
    motivo: 'Edición de producto',
  });

  assert.deepEqual(movements.map((m) => [m.cantidad, m.saldo]), [[-8, 2]]);
});

test('setMainStock with no change records no movement', async () => {
  const calls = setup([{ producto: 'p1', cantidad: 3 }]);

  const movements = await inventoryService.setMainStock([{ productId: 'p1', cantidad: 3 }], {
    session: SESSION,
    motivo: 'Edición de producto',
  });

  assert.deepEqual(movements, []);
  assert.ok(!calls.some(([name]) => name === 'MovimientoStock.insertMany'));
});

test('setMainStock with no entries writes nothing', async () => {
  const calls = setup();

  assert.deepEqual(await inventoryService.setMainStock([], { session: SESSION, motivo: 'x' }), []);
  assert.deepEqual(calls, []);
});

test('setMainStock rejects a negative or non-integer quantity before writing', async () => {
  for (const cantidad of [-1, 1.5, null, undefined, '3']) {
    const calls = setup();
    await assert.rejects(
      inventoryService.setMainStock([{ productId: 'p1', cantidad }], { session: SESSION, motivo: 'x' }),
      /stock/i
    );
    assert.deepEqual(calls, []);
  }
});

test('removeProducts deletes the stock of those products at every store and keeps the ledger', async () => {
  const calls = setup();

  await inventoryService.removeProducts(['p1'], SESSION);

  assert.deepEqual(calls, [['Inventario.deleteMany', { producto: { $in: ['p1'] } }, SESSION]]);
});

test('removeAllProducts deletes every stock row', async () => {
  const calls = setup();

  await inventoryService.removeAllProducts(SESSION);

  assert.deepEqual(calls, [['Inventario.deleteMany', {}, SESSION]]);
});

// ---------- reservations (web orders) ----------

// Stubs the conditional decrements/increments: `stock` maps product -> quantity
const setupMoves = (stock) => {
  const calls = [];
  stub(Sucursal, 'findOne', () => ({ lean: async () => MAIN }));
  stub(Sucursal, 'findOneAndUpdate', () => ({ lean: async () => MAIN }));
  stub(Inventario, 'findOneAndUpdate', (filter, update, options) => ({
    lean: async () => {
      calls.push(['Inventario.findOneAndUpdate', filter, update, options]);
      const current = stock[filter.producto];
      if (current === undefined) return null;
      const needed = filter.cantidad?.$gte ?? 0;
      if (current < needed) return null;
      stock[filter.producto] = current + update.$inc.cantidad;
      return { producto: filter.producto, cantidad: stock[filter.producto] };
    },
  }));
  stub(Inventario, 'find', (filter) => ({
    lean: async () =>
      filter.producto.$in
        .filter((id) => stock[id] !== undefined)
        .map((id) => ({ producto: id, cantidad: stock[id] })),
  }));
  stub(MovimientoStock, 'insertMany', async (docs, options) => {
    calls.push(['MovimientoStock.insertMany', docs, options.session]);
  });
  stub(Producto, 'bulkWrite', async (ops, options) => {
    calls.push(['Producto.bulkWrite', ops, options.session]);
  });
  return calls;
};

const LINES = [
  { productId: 'p1', nombre: 'Cera', cantidad: 2 },
  { productId: 'p2', nombre: 'Shampoo', cantidad: 1 },
];

test('reserveMainStock takes each line only while enough stock remains', async () => {
  const stock = { p1: 5, p2: 1 };
  const calls = setupMoves(stock);

  const movements = await reserveMainStock(LINES, { session: SESSION, motivo: 'Pedido #7' });

  const expected = [
    { producto: 'p1', sucursal: 'main', tipo: 'reserva', cantidad: -2, saldo: 3, motivo: 'Pedido #7' },
    { producto: 'p2', sucursal: 'main', tipo: 'reserva', cantidad: -1, saldo: 0, motivo: 'Pedido #7' },
  ];
  assert.deepEqual(movements, expected);
  assert.deepEqual(stock, { p1: 3, p2: 0 });
  assert.deepEqual(calls[0], [
    'Inventario.findOneAndUpdate',
    { producto: 'p1', sucursal: 'main', cantidad: { $gte: 2 } },
    { $inc: { cantidad: -2 } },
    { new: true, session: SESSION },
  ]);
  assert.deepEqual(calls.slice(2), [
    ['MovimientoStock.insertMany', expected, SESSION],
    [
      'Producto.bulkWrite',
      [
        { updateOne: { filter: { _id: 'p1' }, update: { $set: { stock: 3 } } } },
        { updateOne: { filter: { _id: 'p2' }, update: { $set: { stock: 0 } } } },
      ],
      SESSION,
    ],
  ]);
});

test('reserveMainStock rejects with 409 OUT_OF_STOCK naming every short product and what is left', async () => {
  const stock = { p1: 1, p2: 0 };
  const calls = setupMoves(stock);

  await assert.rejects(
    reserveMainStock(LINES, { session: SESSION, motivo: 'Pedido #7' }),
    {
      statusCode: 409,
      code: 'OUT_OF_STOCK',
      message: 'No hay stock suficiente de: Cera (quedan 1), Shampoo (sin stock)',
    }
  );
  // Nothing is recorded; the caller's transaction rolls back any decrement
  assert.ok(!calls.some(([name]) => name !== 'Inventario.findOneAndUpdate'));
});

test('reserveMainStock treats a product without a stock row as out of stock', async () => {
  setupMoves({ p1: 5 });

  await assert.rejects(reserveMainStock(LINES, { session: SESSION, motivo: 'Pedido #7' }), {
    code: 'OUT_OF_STOCK',
    message: 'No hay stock suficiente de: Shampoo (sin stock)',
  });
});

test('releaseMainStock gives the stock back and records it', async () => {
  const stock = { p1: 3, p2: 0 };
  const calls = setupMoves(stock);

  const movements = await releaseMainStock(LINES, { session: SESSION, motivo: 'Pedido #7 cancelado' });

  assert.deepEqual(stock, { p1: 5, p2: 1 });
  assert.deepEqual(
    movements.map((m) => [m.producto, m.tipo, m.cantidad, m.saldo]),
    [['p1', 'liberacion', 2, 5], ['p2', 'liberacion', 1, 1]]
  );
  assert.deepEqual(calls[0].slice(1), [
    { producto: 'p1', sucursal: 'main' },
    { $inc: { cantidad: 2 } },
    { new: true, session: SESSION },
  ]);
});

test('releaseMainStock skips a product that was deleted since the order', async () => {
  const stock = { p1: 3 };
  setupMoves(stock);

  const movements = await releaseMainStock(LINES, { session: SESSION, motivo: 'Pedido #7 cancelado' });

  assert.deepEqual(movements.map((m) => m.producto), ['p1']);
});

test('reserve and release with no lines write nothing', async () => {
  const calls = setupMoves({});

  assert.deepEqual(await reserveMainStock([], { session: SESSION, motivo: 'x' }), []);
  assert.deepEqual(await releaseMainStock([], { session: SESSION, motivo: 'x' }), []);
  assert.deepEqual(calls, []);
});

test('reserveMainStock fails fast on the latest committed stock, before trying to write', async () => {
  const calls = setupMoves({ p1: 1, p2: 1 });
  const reads = [];
  stub(Inventario, 'find', (filter, projection, options) => ({
    lean: async () => {
      reads.push(options);
      return [{ producto: 'p1', cantidad: 1 }, { producto: 'p2', cantidad: 1 }];
    },
  }));

  await assert.rejects(reserveMainStock(LINES, { session: SESSION, motivo: 'Pedido #7' }), {
    statusCode: 409,
    code: 'OUT_OF_STOCK',
    message: 'No hay stock suficiente de: Cera (quedan 1)',
  });
  // Read outside the transaction (no session): the latest committed value,
  // so a retried order sees the stock others already took instead of colliding again
  assert.deepEqual(reads[0], {});
  assert.deepEqual(calls, []);
});

test('reserveMainStock still refuses when another order takes the stock after the quick check', async () => {
  // The quick check (no session) sees enough; by the conditional update it is gone
  const stock = { p1: 0, p2: 1 };
  const calls = setupMoves(stock);
  const reads = [];
  stub(Inventario, 'find', (filter, projection, options) => ({
    lean: async () => {
      reads.push(options);
      return options.session
        ? [{ producto: 'p1', cantidad: 0 }]
        : [{ producto: 'p1', cantidad: 5 }, { producto: 'p2', cantidad: 1 }];
    },
  }));

  await assert.rejects(reserveMainStock(LINES, { session: SESSION, motivo: 'Pedido #7' }), {
    code: 'OUT_OF_STOCK',
    message: 'No hay stock suficiente de: Cera (sin stock)',
  });
  assert.deepEqual(reads, [{}, { session: SESSION }]);
  assert.ok(!calls.some(([name]) => name === 'MovimientoStock.insertMany'));
});
