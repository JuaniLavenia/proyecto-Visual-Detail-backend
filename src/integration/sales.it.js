// Real-MongoDB checks of store sales (U4): stock taken at the store with
// `venta` movements, nothing saved over the stock, and a store sale racing a
// web order for the last unit. See harness.js for how to run them safely.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');

const { connect, disconnect, createCollections } = require('./harness');
const Producto = require('../models/Product');
const Pedido = require('../models/Order');
const CartItem = require('../models/Cart');
const Counter = require('../models/Counter');
const Sucursal = require('../models/Sucursal');
const Inventario = require('../models/Inventario');
const MovimientoStock = require('../models/MovimientoStock');
const Venta = require('../models/Venta');
const inventoryService = require('../services/inventory.service');
const pedidoService = require('../services/pedido.service');
const ventaService = require('../services/venta.service');
const { ensureOrderCounter } = require('../services/order-counter');
const { withTransaction, isTransientTransactionError } = require('../utils/with-transaction');

const MODELS = [Producto, Pedido, CartItem, Counter, Sucursal, Inventario, MovimientoStock, Venta];
const SELLER = { _id: new Types.ObjectId(), nombre: 'Carlos' };

let store;

before(async () => {
  await connect();
  await createCollections(MODELS);
  await ensureOrderCounter();
});
after(disconnect);

beforeEach(async () => {
  await Promise.all([Producto, Pedido, CartItem, Inventario, MovimientoStock, Venta].map((Model) => Model.deleteMany({})));
  store = await inventoryService.getMainStore();
});

const productWithStock = async (stock, price = 1500) => {
  const producto = await Producto.create({ name: `Producto ${new Types.ObjectId()}`, price, stock, capacity: '500ml', category: 'Ceras' });
  await withTransaction(Producto, (session) =>
    inventoryService.setMainStock([{ productId: producto._id, cantidad: stock }], { session, motivo: 'Test' })
  );
  return producto;
};

const sell = (lineas, medioPago = 'efectivo') => ventaService.create({ sucursal: store, vendedor: SELLER, lineas, medioPago });

const stockOf = async (productId) => {
  const [row, producto, movements] = await Promise.all([
    Inventario.findOne({ producto: productId, sucursal: store._id }).lean(),
    Producto.findById(productId).lean(),
    MovimientoStock.find({ producto: productId, motivo: { $ne: 'Test' } }).lean(),
  ]);
  return { cantidad: row.cantidad, mirror: producto.stock, movements };
};

test('a store sale takes the stock, mirrors it and records a venta movement with its number', async () => {
  const cera = await productWithStock(5, 1500);

  const venta = await sell([{ productId: cera._id, cantidad: 2 }], 'debito');

  assert.equal(venta.total, 3000);
  assert.equal(venta.vendedorNombre, 'Carlos');
  assert.equal(venta.medioPago, 'debito');
  const state = await stockOf(cera._id);
  assert.equal(state.cantidad, 3);
  assert.equal(state.mirror, 3);
  assert.equal(state.movements.length, 1);
  assert.equal(state.movements[0].tipo, 'venta');
  assert.equal(state.movements[0].cantidad, -2);
  assert.equal(state.movements[0].motivo, `Venta #${venta.numeroVenta}`);
  assert.equal(await Venta.countDocuments(), 1);
});

test('a sale over the stock is refused and saves nothing, not even its other lines', async () => {
  const cera = await productWithStock(5);
  const shampoo = await productWithStock(1);

  await assert.rejects(
    sell([{ productId: cera._id, cantidad: 2 }, { productId: shampoo._id, cantidad: 2 }]),
    { statusCode: 409, code: 'OUT_OF_STOCK' }
  );

  assert.equal((await stockOf(cera._id)).cantidad, 5);
  assert.equal((await stockOf(shampoo._id)).cantidad, 1);
  assert.equal(await Venta.countDocuments(), 0);
  assert.equal(await MovimientoStock.countDocuments({ motivo: { $ne: 'Test' } }), 0);
});

test('a store sale and a web order racing for the last unit: exactly one gets it', async () => {
  const cera = await productWithStock(1);
  const buyer = { _id: new Types.ObjectId(), phone: '+5491145678901', role: 'minorista' };

  const results = await Promise.allSettled([
    sell([{ productId: cera._id, cantidad: 1 }]),
    pedidoService.createForUser(buyer, { productos: [{ productId: cera._id, cantidad: 1 }] }),
  ]);

  const won = results.filter((r) => r.status === 'fulfilled').length;
  assert.equal(won, 1);
  const loser = results.find((r) => r.status === 'rejected').reason;
  assert.ok(loser.code === 'OUT_OF_STOCK' || isTransientTransactionError(loser), String(loser.code));
  const state = await stockOf(cera._id);
  assert.equal(state.cantidad, 0);
  assert.equal(state.mirror, 0);
  assert.equal(state.movements.length, 1);
  assert.equal((await Venta.countDocuments()) + (await Pedido.countDocuments({ stockReservado: true })), 1);
});

test('the catalog for the sales screen shows the store stock', async () => {
  const cera = await productWithStock(4);

  const catalog = await ventaService.listCatalog(store._id);

  const row = catalog.find((p) => String(p._id) === String(cera._id));
  assert.equal(row.stock, 4);
  assert.equal(row.precioMayorista, undefined);
});
