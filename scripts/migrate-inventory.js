/**
 * One-off migration to stock per store (see src/utils/plan-inventory-migration.js):
 * creates the main store ("Local principal") and one Inventario row per product
 * with its current Product.stock, each recorded as an `ajuste` movement.
 * Idempotent: products that already have a row are left alone.
 *
 * It only creates the new collections (sucursals, inventarios,
 * movimientostocks). The only existing data it changes is a missing, negative
 * or non-integer Product.stock, which becomes 0 (listed in the dry-run).
 * To undo it, drop those three collections.
 *
 * Run it AFTER deploying the code that writes stock through the inventory,
 * so no admin edit changes Product.stock without its row in between.
 * Dry-run by default: prints the plan, writes nothing.
 *
 * Uso:
 *   node scripts/migrate-inventory.js            (dry-run)
 *   node scripts/migrate-inventory.js --apply    (escribe los cambios)
 *   pnpm migrate:inventory [-- --apply]
 */

require('dotenv').config();

const mongoose = require('mongoose');
const config = require('../src/config');
const Producto = require('../src/models/Product');
const Sucursal = require('../src/models/Sucursal');
const Inventario = require('../src/models/Inventario');
const MovimientoStock = require('../src/models/MovimientoStock');
const inventoryService = require('../src/services/inventory.service');
const { withTransaction } = require('../src/utils/with-transaction');
const { planInventoryMigration } = require('../src/utils/plan-inventory-migration');

const apply = process.argv.includes('--apply');

const quote = (value) => JSON.stringify(value);

const NAMESPACE_EXISTS = 48;

const createCollectionIfMissing = async (Model) => {
  try {
    await Model.createCollection();
  } catch (err) {
    if (err.code !== NAMESPACE_EXISTS) throw err;
  }
};

// Reads products and the main store's rows; inside the transaction when applying,
// so the plan and the writes see the same data
const loadPlan = async (session) => {
  const store = await Sucursal.findOne({ principal: true }, null, { session }).lean();
  const [products, inventory] = await Promise.all([
    Producto.find({}, { name: 1, stock: 1 }, { session }).lean(),
    store ? Inventario.find({ sucursal: store._id }, { producto: 1, cantidad: 1 }, { session }).lean() : [],
  ]);
  return { store, plan: planInventoryMigration({ products, inventory }) };
};

const printPlan = ({ store, plan }) => {
  console.log(
    store
      ? `Sucursal principal: ${quote(store.nombre)} (${store._id})`
      : `Sucursal principal: no existe, se crea ${quote(inventoryService.MAIN_STORE_NAME)}`
  );
  for (const entry of plan.create) {
    console.log(`crear stock: ${quote(entry.name)} (${entry.productId}) → ${entry.cantidad}`);
  }
  for (const entry of plan.invalid) {
    console.log(`AVISO stock inválido: ${quote(entry.name)} (${entry.productId}) tenía ${quote(entry.stock)}, queda en 0`);
  }
  for (const entry of plan.mismatched) {
    console.log(
      `AVISO no coincide: ${quote(entry.name)} (${entry.productId}) Product.stock=${entry.stock}, inventario=${entry.cantidad} (no se cambia)`
    );
  }
  console.log(
    `Resumen: ${plan.create.length} a crear, ${plan.alreadyMigrated} ya migrados, ` +
      `${plan.invalid.length} con stock inválido, ${plan.mismatched.length} que no coinciden`
  );
};

const main = async () => {
  // Models are compiled at require time; without these flags Mongoose would create
  // collections and build every schema index on connect, even in dry-run.
  await mongoose.connect(config.get('mongo.uri'), {
    ...config.get('mongo.options'),
    autoIndex: false,
    autoCreate: false,
  });
  console.log(`Conectado a MongoDB (${apply ? 'APPLY' : 'dry-run'})`);

  if (!apply) {
    printPlan(await loadPlan());
    console.log('Dry-run: no se escribió nada. Corré con --apply para migrar.');
    return;
  }

  // Collections and unique indexes must exist before the transaction writes
  for (const Model of [Sucursal, Inventario, MovimientoStock]) {
    await createCollectionIfMissing(Model);
    await Model.createIndexes();
  }

  const result = await withTransaction(Producto, async (session) => {
    const loaded = await loadPlan(session);
    printPlan(loaded);
    const movements = await inventoryService.setMainStock(
      loaded.plan.create.map(({ productId, cantidad }) => ({ productId, cantidad })),
      { session, motivo: 'Migración inicial' }
    );
    return { created: loaded.plan.create.length, movements: movements.length };
  });

  console.log(`Listo: ${result.created} fila(s) de stock creadas, ${result.movements} movimiento(s) registrados`);
};

main()
  .catch((err) => {
    console.error('Error:', err.message);
    process.exitCode = 1;
  })
  .finally(() => mongoose.disconnect());
