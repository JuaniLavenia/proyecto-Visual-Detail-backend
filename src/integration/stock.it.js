// Real-MongoDB checks of stock per store and web order reservations (U1/U2):
// concurrency, exactly-once reserve/release, the Product.stock mirror and the
// unique indexes. See harness.js for how to run them safely.
const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');
const { Types } = require('mongoose');

const { connect, disconnect, createCollections } = require('./harness');
const Producto = require('../models/Product');
const Category = require('../models/Category');
const Pedido = require('../models/Order');
const CartItem = require('../models/Cart');
const Counter = require('../models/Counter');
const Sucursal = require('../models/Sucursal');
const Inventario = require('../models/Inventario');
const MovimientoStock = require('../models/MovimientoStock');
const inventoryService = require('../services/inventory.service');
const pedidoService = require('../services/pedido.service');
const productService = require('../services/product.service');
const { ensureOrderCounter } = require('../services/order-counter');
const { withTransaction, isTransientTransactionError } = require('../utils/with-transaction');

const MODELS = [Producto, Category, Pedido, CartItem, Counter, Sucursal, Inventario, MovimientoStock];
const PHONE = '+5491145678901';
// Failures a concurrent caller may legitimately get; anything else is a bug
const EXPECTED_REJECTIONS = ['OUT_OF_STOCK', 'WRITE_CONFLICT', 'ORDER_CHANGED', 'INVALID_STATE'];

const buyer = () => ({ _id: new Types.ObjectId(), phone: PHONE, role: 'minorista' });

before(async () => {
  await connect();
  await createCollections(MODELS);
  await ensureOrderCounter();
});

after(disconnect);

beforeEach(async () => {
  await Promise.all(
    [Producto, Pedido, CartItem, Inventario, MovimientoStock, Category].map((Model) => Model.deleteMany({}))
  );
});

/** A product with `stock` units at the main store, as the admin would leave it. */
const productWithStock = async (stock, name = `Producto ${new Types.ObjectId()}`) => {
  const producto = await Producto.create({ name, price: 100, stock, capacity: '500ml', category: 'Ceras' });
  await withTransaction(Producto, (session) =>
    inventoryService.setMainStock([{ productId: producto._id, cantidad: stock }], { session, motivo: 'Test' })
  );
  return producto;
};

/** Main store stock, its Product.stock mirror and the movements after the setup. */
const stockState = async (productId) => {
  const store = await Sucursal.findOne({ principal: true }).lean();
  const [row, producto, movements] = await Promise.all([
    Inventario.findOne({ producto: productId, sucursal: store._id }).lean(),
    Producto.findById(productId).lean(),
    MovimientoStock.find({ producto: productId, motivo: { $ne: 'Test' } }).sort({ createdAt: 1, _id: 1 }).lean(),
  ]);
  return { cantidad: row?.cantidad, mirror: producto?.stock, movements };
};

const order = (user, producto, cantidad) =>
  pedidoService.createForUser(user, { productos: [{ productId: producto._id, cantidad }] });

// The code the client would get: the error middleware answers a transient
// transaction error (raw driver code 112) with 409 WRITE_CONFLICT
const clientCode = (err) => (isTransientTransactionError(err) ? 'WRITE_CONFLICT' : err?.code ?? err?.message);

const rejectionCodes = (results) =>
  results.filter((r) => r.status === 'rejected').map((r) => clientCode(r.reason));

const assertOnlyExpectedRejections = (results) => {
  for (const code of rejectionCodes(results)) {
    assert.ok(EXPECTED_REJECTIONS.includes(code), `unexpected failure: ${code}`);
  }
};

test('only one main store can exist (partial unique index)', async () => {
  const main = await inventoryService.getMainStore();
  assert.equal(main.principal, true);

  await assert.rejects(Sucursal.create({ nombre: 'Otra principal', principal: true }), { code: 11000 });
  // Non-main stores are not limited
  await Sucursal.create({ nombre: 'Sucursal 2' });
  await Sucursal.create({ nombre: 'Sucursal 3' });
  assert.equal(await Sucursal.countDocuments({ principal: true }), 1);
  await Sucursal.deleteMany({ principal: false });
});

test('an order takes its stock and mirrors it; cancelling gives it back exactly once', async () => {
  const producto = await productWithStock(5);

  const pedido = await order(buyer(), producto, 2);
  assert.equal(pedido.stockReservado, true);
  let state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [3, 3]);

  await pedidoService.changeStatus(pedido._id, 'Cancelado');
  // Cancelling again releases nothing more
  await pedidoService.changeStatus(pedido._id, 'Cancelado');

  state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [5, 5]);
  assert.deepEqual(state.movements.map((m) => [m.tipo, m.cantidad, m.saldo]), [
    ['reserva', -2, 3],
    ['liberacion', 2, 5],
  ]);
  const stored = await Pedido.findById(pedido._id).lean();
  assert.deepEqual([stored.estado, stored.stockReservado], ['Cancelado', false]);
});

test('an order without enough stock saves nothing and keeps the cart', async () => {
  const producto = await productWithStock(1);
  const user = buyer();
  await CartItem.create({ userId: user._id, products: [{ product: producto._id, quantity: 3 }] });

  await assert.rejects(order(user, producto, 3), {
    statusCode: 409,
    code: 'OUT_OF_STOCK',
    message: `No hay stock suficiente de: ${producto.name} (quedan 1)`,
  });

  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror, state.movements.length], [1, 1, 0]);
  assert.equal(await Pedido.countDocuments({ usuario: user._id }), 0);
  const cart = await CartItem.findOne({ userId: user._id }).lean();
  assert.equal(cart.products.length, 1);
});

test('two concurrent orders for the last unit: one wins, the other is OUT_OF_STOCK, never a 500', async () => {
  const producto = await productWithStock(1);

  const results = await Promise.allSettled([order(buyer(), producto, 1), order(buyer(), producto, 1)]);

  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.deepEqual(rejectionCodes(results), ['OUT_OF_STOCK']);
  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror, state.movements.length], [0, 0, 1]);
  assert.equal(await Pedido.countDocuments({ stockReservado: true }), 1);
});

test('two concurrent orders with plenty of stock both succeed', async () => {
  const producto = await productWithStock(10);

  const results = await Promise.allSettled([order(buyer(), producto, 2), order(buyer(), producto, 3)]);

  assert.deepEqual(rejectionCodes(results), []);
  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [5, 5]);
  assert.deepEqual(state.movements.map((m) => m.cantidad).sort(), [-2, -3].sort());
});

test('a burst of concurrent orders never oversells and keeps stock, mirror and ledger in agreement', async () => {
  const producto = await productWithStock(3);

  const results = await Promise.allSettled(Array.from({ length: 6 }, () => order(buyer(), producto, 1)));

  console.log(`  burst: ${results.filter((r) => r.status === 'fulfilled').length} sold, rejections ${JSON.stringify(rejectionCodes(results))}`);
  assertOnlyExpectedRejections(results);
  const won = results.filter((r) => r.status === 'fulfilled').length;
  // Never oversold. The orders run one at a time on the shared stock row, so
  // how the losers end depends on latency: OUT_OF_STOCK when the winners commit
  // within their retry budget, WRITE_CONFLICT ("Intentá de nuevo") when it runs
  // out first. Both save nothing; from a laptop to Atlas both happen.
  assert.ok(won >= 1 && won <= 3, `sold ${won} units with 3 in stock`);
  for (const code of rejectionCodes(results)) {
    assert.ok(['OUT_OF_STOCK', 'WRITE_CONFLICT'].includes(code), code);
  }
  const state = await stockState(producto._id);
  assert.equal(state.cantidad, 3 - won);
  assert.equal(state.mirror, state.cantidad);
  assert.equal(state.movements.length, won);
  assert.equal(await Pedido.countDocuments({ stockReservado: true }), won);
});

test('owner cancel racing an admin complete: stock always matches the final status', async () => {
  for (let round = 0; round < 3; round += 1) {
    const producto = await productWithStock(4);
    const pedido = await order(buyer(), producto, 2);

    const results = await Promise.allSettled([
      pedidoService.changeStatus(pedido._id, 'Cancelado', { onlyIfPending: true }),
      pedidoService.changeStatus(pedido._id, 'Completado'),
    ]);

    assertOnlyExpectedRejections(results);
    const stored = await Pedido.findById(pedido._id).lean();
    const holds = stored.estado !== 'Cancelado';
    assert.equal(stored.stockReservado, holds);
    const state = await stockState(producto._id);
    assert.equal(state.cantidad, holds ? 2 : 4, `round ${round}: ${stored.estado}`);
    assert.equal(state.mirror, state.cantidad);
    const ledger = state.movements.reduce((sum, m) => sum + m.cantidad, 4);
    assert.equal(ledger, state.cantidad, 'the ledger explains the stock');
  }
});

test('cancel, reopen and cancel again returns to the starting stock', async () => {
  const producto = await productWithStock(5);
  const pedido = await order(buyer(), producto, 2);

  await pedidoService.changeStatus(pedido._id, 'Cancelado');
  await pedidoService.changeStatus(pedido._id, 'Pendiente');
  await pedidoService.changeStatus(pedido._id, 'Completado');
  await pedidoService.changeStatus(pedido._id, 'Cancelado');

  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [5, 5]);
  assert.deepEqual(state.movements.map((m) => m.tipo), ['reserva', 'liberacion', 'reserva', 'liberacion']);
});

test('reopening a cancelled order without stock left fails and changes nothing', async () => {
  const producto = await productWithStock(2);
  const pedido = await order(buyer(), producto, 2);
  await pedidoService.changeStatus(pedido._id, 'Cancelado');
  await order(buyer(), producto, 2);

  await assert.rejects(pedidoService.changeStatus(pedido._id, 'Pendiente'), { code: 'OUT_OF_STOCK' });

  const stored = await Pedido.findById(pedido._id).lean();
  assert.deepEqual([stored.estado, stored.stockReservado], ['Cancelado', false]);
  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [0, 0]);
});

test('an order from before reservations gives back nothing when cancelled', async () => {
  const producto = await productWithStock(5);
  // Stored the way orders were before stockReservado existed
  const { insertedId } = await Pedido.collection.insertOne({
    numeroPedido: 999999,
    usuario: new Types.ObjectId(),
    productos: [{ producto: producto._id, nombre: producto.name, cantidad: 2, precio: 100 }],
    total: 200,
    estado: 'Pendiente',
  });

  await pedidoService.changeStatus(insertedId, 'Cancelado');

  const state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror, state.movements.length], [5, 5, 0]);
});

test('cancelling an order whose product was deleted still works', async () => {
  const producto = await productWithStock(5);
  const pedido = await order(buyer(), producto, 2);
  await productService.delete(producto._id);

  const updated = await pedidoService.changeStatus(pedido._id, 'Cancelado');

  assert.equal(updated.estado, 'Cancelado');
  assert.equal(await Inventario.countDocuments({ producto: producto._id }), 0);
});

test('product create, stock edit and delete keep stock, mirror and ledger together', async () => {
  await Category.create({ name: 'Ceras', slug: 'ceras', isActive: true });

  const producto = await productService.create({ name: 'cera test', price: 100, stock: '7', capacity: '1L', category: 'Ceras' });
  let state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [7, 7]);

  await productService.update(producto._id, { stock: 4 });
  state = await stockState(producto._id);
  assert.deepEqual([state.cantidad, state.mirror], [4, 4]);
  assert.deepEqual(state.movements.map((m) => [m.motivo, m.cantidad, m.saldo]), [
    ['Alta de producto', 7, 7],
    ['Edición de producto', -3, 4],
  ]);

  await productService.delete(producto._id);
  assert.equal(await Inventario.countDocuments({ producto: producto._id }), 0);
  assert.equal(await MovimientoStock.countDocuments({ producto: producto._id }), 2, 'the ledger stays');
});

test('concurrent orders for different products do not conflict with each other', async () => {
  const productos = await Promise.all(Array.from({ length: 6 }, () => productWithStock(2)));
  // Warm-up, so the shared main store exists and every order only reads it
  await order(buyer(), productos[0], 1);

  const results = await Promise.allSettled(productos.map((producto) => order(buyer(), producto, 1)));

  assert.deepEqual(rejectionCodes(results), []);
  for (const [i, producto] of productos.entries()) {
    const state = await stockState(producto._id);
    assert.equal(state.cantidad, i === 0 ? 0 : 1);
    assert.equal(state.mirror, state.cantidad);
  }
});
