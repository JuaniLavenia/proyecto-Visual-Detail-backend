const test = require('node:test');
const assert = require('node:assert/strict');

const Sucursal = require('./Sucursal');
const Inventario = require('./Inventario');
const MovimientoStock = require('./MovimientoStock');

const PRODUCT_ID = '64b7f0c2a1b2c3d4e5f60801';
const STORE_ID = '64b7f0c2a1b2c3d4e5f60901';

const indexWith = (Model, fields) =>
  Model.schema.indexes().find(([keys]) => JSON.stringify(keys) === JSON.stringify(fields));

test('Inventario has one row per product and store', () => {
  const found = indexWith(Inventario, { producto: 1, sucursal: 1 });
  assert.ok(found, 'missing index on producto + sucursal');
  assert.equal(found[1].unique, true);
});

test('only one Sucursal can be the main store', () => {
  const found = indexWith(Sucursal, { principal: 1 });
  assert.ok(found, 'missing index on principal');
  assert.equal(found[1].unique, true);
  assert.deepEqual(found[1].partialFilterExpression, { principal: true });
});

test('Inventario rejects a negative quantity', () => {
  const error = new Inventario({ producto: PRODUCT_ID, sucursal: STORE_ID, cantidad: -1 }).validateSync();
  assert.ok(error?.errors.cantidad);
});

test('MovimientoStock only accepts the known movement types', () => {
  const base = { producto: PRODUCT_ID, sucursal: STORE_ID, cantidad: -2, saldo: 3 };
  for (const tipo of ['venta', 'reserva', 'liberacion', 'ajuste', 'reposicion']) {
    assert.equal(new MovimientoStock({ ...base, tipo }).validateSync(), undefined, tipo);
  }
  assert.ok(new MovimientoStock({ ...base, tipo: 'regalo' }).validateSync()?.errors.tipo);
});
