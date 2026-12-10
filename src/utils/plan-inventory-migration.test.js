const test = require('node:test');
const assert = require('node:assert/strict');

const { planInventoryMigration } = require('./plan-inventory-migration');

test('moves the stock of every product without a stock row into the main store', () => {
  const plan = planInventoryMigration({
    products: [
      { _id: 'p1', name: 'Cera', stock: 4 },
      { _id: 'p2', name: 'Shampoo', stock: 0 },
    ],
    inventory: [],
  });

  assert.deepEqual(plan, {
    create: [
      { productId: 'p1', name: 'Cera', cantidad: 4 },
      { productId: 'p2', name: 'Shampoo', cantidad: 0 },
    ],
    invalid: [],
    mismatched: [],
    alreadyMigrated: 0,
  });
});

test('is idempotent: products that already have a stock row are left alone', () => {
  const plan = planInventoryMigration({
    products: [{ _id: 'p1', name: 'Cera', stock: 4 }],
    inventory: [{ producto: 'p1', cantidad: 4 }],
  });

  assert.deepEqual(plan.create, []);
  assert.equal(plan.alreadyMigrated, 1);
});

test('a missing, negative or non-integer stock becomes 0 and is reported', () => {
  const plan = planInventoryMigration({
    products: [
      { _id: 'p1', name: 'Sin stock' },
      { _id: 'p2', name: 'Negativo', stock: -3 },
      { _id: 'p3', name: 'Decimal', stock: 1.5 },
    ],
    inventory: [],
  });

  assert.deepEqual(plan.create.map((entry) => entry.cantidad), [0, 0, 0]);
  assert.deepEqual(plan.invalid, [
    { productId: 'p1', name: 'Sin stock', stock: undefined },
    { productId: 'p2', name: 'Negativo', stock: -3 },
    { productId: 'p3', name: 'Decimal', stock: 1.5 },
  ]);
});

test('reports a stock row that differs from Product.stock without changing it', () => {
  const plan = planInventoryMigration({
    products: [{ _id: 'p1', name: 'Cera', stock: 4 }],
    inventory: [{ producto: 'p1', cantidad: 6 }],
  });

  assert.deepEqual(plan.create, []);
  assert.deepEqual(plan.mismatched, [{ productId: 'p1', name: 'Cera', stock: 4, cantidad: 6 }]);
});

test('matches stock rows by product id whatever its type (ObjectId or string)', () => {
  const objectIdLike = { toString: () => 'p1' };
  const plan = planInventoryMigration({
    products: [{ _id: objectIdLike, name: 'Cera', stock: 4 }],
    inventory: [{ producto: { toString: () => 'p1' }, cantidad: 4 }],
  });

  assert.deepEqual(plan.create, []);
  assert.equal(plan.alreadyMigrated, 1);
});
