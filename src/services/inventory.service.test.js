// Stock per store: Inventario is the source of truth, every change is recorded
// in MovimientoStock, and Product.stock mirrors the main store.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const Producto = require('../models/Product');
const Sucursal = require('../models/Sucursal');
const Inventario = require('../models/Inventario');
const MovimientoStock = require('../models/MovimientoStock');
const inventoryService = require('./inventory.service');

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
const setup = (stored = []) => {
  const calls = [];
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

test('getMainStore creates "Local principal" only when no main store exists', async () => {
  const calls = setup();

  const store = await inventoryService.getMainStore(SESSION);

  assert.equal(store, MAIN);
  assert.deepEqual(calls, [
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
