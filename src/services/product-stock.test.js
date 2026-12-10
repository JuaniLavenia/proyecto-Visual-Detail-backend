// Every product write that touches stock goes through the inventory service in
// the same transaction, so Inventario, MovimientoStock and Product.stock agree.
const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');

const Producto = require('../models/Product');
const Brand = require('../models/Brand');
const Category = require('../models/Category');
const inventoryService = require('./inventory.service');
const productService = require('./product.service');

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

const PRODUCT_ID = '64b7f0c2a1b2c3d4e5f60801';

const fakeSession = () => {
  const events = [];
  const session = {
    events,
    startTransaction: () => events.push('start'),
    inTransaction: () => events.includes('start') && !events.includes('commit'),
    commitTransaction: async () => events.push('commit'),
    abortTransaction: async () => events.push('abort'),
    endSession: async () => events.push('end'),
  };
  stub(Producto, 'startSession', async () => session);
  return session;
};

const noTransaction = () => stub(Producto, 'startSession', async () => assert.fail('must not open a transaction'));

// Records the inventory calls with the session they ran in
const spyInventory = () => {
  const calls = [];
  stub(inventoryService, 'setMainStock', async (entries, options) => {
    calls.push(['setMainStock', entries, options]);
    return [];
  });
  stub(inventoryService, 'removeProducts', async (ids, session) => {
    calls.push(['removeProducts', ids, session]);
  });
  stub(inventoryService, 'removeAllProducts', async (session) => {
    calls.push(['removeAllProducts', session]);
  });
  return calls;
};

const leanResult = (value) => () => ({ lean: async () => value });

test('create saves the product and its stock in one transaction', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  let savedWith;
  stub(Producto.prototype, 'save', async function save(options) {
    savedWith = options;
    return this;
  });

  const producto = await productService.create({ name: 'cera', price: 100, stock: 6, capacity: '500ml' });

  assert.equal(savedWith.session, session);
  assert.deepEqual(inventory, [
    ['setMainStock', [{ productId: producto._id, cantidad: 6 }], { session, motivo: 'Alta de producto' }],
  ]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('create rolls back the product when the stock cannot be recorded', async () => {
  const session = fakeSession();
  stub(Producto.prototype, 'save', async function save() {
    return this;
  });
  stub(inventoryService, 'setMainStock', async () => {
    throw new Error('write conflict');
  });

  await assert.rejects(productService.create({ name: 'cera', price: 100, stock: 6, capacity: '500ml' }), /write conflict/);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

test('update with stock records the new stock in the same transaction', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stub(Producto, 'findById', leanResult({ _id: PRODUCT_ID, brand: 'Sonax', category: 'Ceras' }));
  let updateArgs;
  stub(Producto, 'findByIdAndUpdate', async (id, update, options) => {
    updateArgs = [id, update, options];
    return { _id: PRODUCT_ID, stock: 9 };
  });

  await productService.update(PRODUCT_ID, { price: 120, stock: 9 });

  assert.deepEqual(updateArgs, [
    PRODUCT_ID,
    { $set: { price: 120, stock: 9 } },
    { new: true, runValidators: true, session },
  ]);
  assert.deepEqual(inventory, [
    ['setMainStock', [{ productId: PRODUCT_ID, cantidad: 9 }], { session, motivo: 'Edición de producto' }],
  ]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('update without stock keeps the plain update and leaves the stock alone', async () => {
  noTransaction();
  const inventory = spyInventory();
  stub(Producto, 'findById', leanResult({ _id: PRODUCT_ID, brand: 'Sonax', category: 'Ceras' }));
  let updateArgs;
  stub(Producto, 'findByIdAndUpdate', async (id, update, options) => {
    updateArgs = [id, update, options];
    return { _id: PRODUCT_ID };
  });

  await productService.update(PRODUCT_ID, { price: 120 });

  assert.deepEqual(updateArgs, [PRODUCT_ID, { $set: { price: 120 } }, { new: true, runValidators: true }]);
  assert.deepEqual(inventory, []);
});

test('update of a missing product with stock is a 404 and records nothing', async () => {
  fakeSession();
  const inventory = spyInventory();
  stub(Producto, 'findById', leanResult(null));

  await assert.rejects(productService.update(PRODUCT_ID, { stock: 3 }), { statusCode: 404 });
  assert.deepEqual(inventory, []);
});

test('delete removes the product and its stock in one transaction', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  let deleteArgs;
  stub(Producto, 'findByIdAndDelete', async (id, options) => {
    deleteArgs = [id, options];
    return { _id: PRODUCT_ID };
  });

  assert.equal(await productService.delete(PRODUCT_ID), true);
  assert.deepEqual(deleteArgs, [PRODUCT_ID, { session }]);
  assert.deepEqual(inventory, [['removeProducts', [PRODUCT_ID], session]]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('delete of a missing product is a 404 and removes no stock', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stub(Producto, 'findByIdAndDelete', async () => null);

  await assert.rejects(productService.delete(PRODUCT_ID), { statusCode: 404 });
  assert.deepEqual(inventory, []);
  assert.deepEqual(session.events, ['start', 'abort', 'end']);
});

const BRANDS = [{ name: 'Sonax', slug: 'sonax', isActive: true }];
const CATEGORIES = [{ name: 'Ceras', slug: 'ceras', isActive: true }];
const row = (number, data) => ({
  row: number,
  data: { name: 'Cera', price: 100, stock: 1, capacity: '500ml', category: 'Ceras', brand: 'Sonax', ...data },
});

test('bulkUpsert writes the rows and their stock in one transaction', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stub(Brand, 'find', leanResult(BRANDS));
  stub(Category, 'find', leanResult(CATEGORIES));
  stub(Producto, 'find', leanResult([{ _id: 'p1', name: 'Cera', capacity: '500ml', brand: 'Sonax' }]));
  let written;
  stub(Producto, 'bulkWrite', async (ops, options) => {
    written = [ops, options];
    return { insertedCount: 1, matchedCount: 1, modifiedCount: 1 };
  });

  const result = await productService.bulkUpsert([row(2, { stock: 4 }), row(3, { name: 'Shampoo', stock: 7 })], {});

  assert.deepEqual(result, { errors: [], total: 2, upserted: 1, modified: 1, matched: 1 });
  const [ops, options] = written;
  assert.equal(options.session, session);
  const insertedId = ops[1].insertOne.document._id;
  assert.ok(insertedId instanceof Types.ObjectId, 'new products get their _id before the write');
  assert.deepEqual(inventory, [
    [
      'setMainStock',
      [
        { productId: 'p1', cantidad: 4 },
        { productId: insertedId, cantidad: 7 },
      ],
      { session, motivo: 'Importación de planilla' },
    ],
  ]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});

test('replaceCatalog drops the old stock and records the stock of the new catalog', async () => {
  const session = fakeSession();
  const inventory = spyInventory();
  stub(Brand, 'find', leanResult(BRANDS));
  stub(Category, 'find', leanResult(CATEGORIES));
  stub(Producto, 'deleteMany', async () => ({ deletedCount: 3 }));
  stub(Producto, 'insertMany', async (docs) => docs.map((doc, i) => ({ _id: `new${i}`, ...doc })));

  await productService.replaceCatalog([row(2, { stock: 2 }), row(3, { name: 'Shampoo', stock: 0 })], {});

  assert.deepEqual(inventory, [
    ['removeAllProducts', session],
    [
      'setMainStock',
      [
        { productId: 'new0', cantidad: 2 },
        { productId: 'new1', cantidad: 0 },
      ],
      { session, motivo: 'Reemplazo de catálogo' },
    ],
  ]);
  assert.deepEqual(session.events, ['start', 'commit', 'end']);
});
