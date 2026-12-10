// Real-MongoDB check of scripts/migrate-inventory.js: the dry-run writes
// nothing (not even empty collections), --apply moves Product.stock into the
// main store, and a second run changes nothing.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const mongoose = require('mongoose');
const { connect, disconnect, createCollections } = require('./harness');
const Producto = require('../models/Product');

const SCRIPT = path.join(__dirname, '..', '..', 'scripts', 'migrate-inventory.js');
const NEW_COLLECTIONS = ['sucursals', 'inventarios', 'movimientostocks'];

let uri;

before(async () => {
  ({ uri } = await connect());
  await createCollections([Producto]);
});

after(disconnect);

// Runs the script against the test database only (dotenv never overrides
// a variable that is already set)
const migrate = (...args) => {
  const run = spawnSync(process.execPath, [SCRIPT, ...args], {
    env: { ...process.env, MONGODB_URI: uri },
    encoding: 'utf8',
    timeout: 120000,
  });
  assert.equal(run.status, 0, `migrate ${args.join(' ')} failed:\n${run.stdout}\n${run.stderr}`);
  return run.stdout;
};

const collectionNames = async () =>
  (await mongoose.connection.db.listCollections().toArray()).map((c) => c.name);

test('dry-run, apply and re-run of the inventory migration', async () => {
  const products = await Producto.collection.insertMany([
    { name: 'Cera', price: 100, stock: 4, capacity: '500ml', category: 'Ceras' },
    { name: 'Shampoo', price: 50, stock: 0, capacity: '1L', category: 'Lavado' },
    { name: 'Sin stock', price: 10, capacity: '1L', category: 'Lavado' },
  ]);
  const [ceraId, shampooId, missingId] = Object.values(products.insertedIds);

  const dryRun = migrate();
  assert.match(dryRun, /no existe, se crea "Local principal"/);
  assert.match(dryRun, /AVISO stock inválido: "Sin stock"/);
  assert.match(dryRun, /Resumen: 3 a crear, 0 ya migrados, 1 con stock inválido, 0 que no coinciden/);
  const afterDryRun = await collectionNames();
  for (const name of NEW_COLLECTIONS) {
    assert.ok(!afterDryRun.includes(name), `dry-run created ${name}`);
  }

  const applied = migrate('--apply');
  assert.match(applied, /Listo: 3 fila\(s\) de stock creadas, 1 movimiento\(s\) registrados/);

  const db = mongoose.connection.db;
  const store = await db.collection('sucursals').findOne({ principal: true });
  assert.equal(store.nombre, 'Local principal');
  const rows = await db.collection('inventarios').find({ sucursal: store._id }).toArray();
  const byProduct = new Map(rows.map((row) => [String(row.producto), row.cantidad]));
  assert.deepEqual(
    [byProduct.get(String(ceraId)), byProduct.get(String(shampooId)), byProduct.get(String(missingId))],
    [4, 0, 0]
  );
  // The invalid stock is the only existing document the migration changes
  const missing = await Producto.collection.findOne({ _id: missingId });
  assert.equal(missing.stock, 0);
  const movements = await db.collection('movimientostocks').find({}).toArray();
  assert.deepEqual(
    movements.map((m) => [String(m.producto), m.tipo, m.cantidad, m.saldo, m.motivo]),
    [[String(ceraId), 'ajuste', 4, 4, 'Migración inicial']]
  );

  const rerun = migrate();
  assert.match(rerun, /Resumen: 0 a crear, 3 ya migrados, 0 con stock inválido, 0 que no coinciden/);
  const reapplied = migrate('--apply');
  assert.match(reapplied, /Listo: 0 fila\(s\) de stock creadas, 0 movimiento\(s\) registrados/);
  assert.equal(await db.collection('inventarios').countDocuments(), 3);
});
