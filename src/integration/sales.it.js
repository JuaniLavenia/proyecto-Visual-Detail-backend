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
const User = require('../models/User');
const clienteService = require('../services/pos-cliente.service');
const passwordResetService = require('../services/password-reset.service');
const inventoryService = require('../services/inventory.service');
const pedidoService = require('../services/pedido.service');
const ventaService = require('../services/venta.service');
const { ensureOrderCounter } = require('../services/order-counter');
const { withTransaction, isTransientTransactionError } = require('../utils/with-transaction');

const MODELS = [Producto, Pedido, CartItem, Counter, Sucursal, Inventario, MovimientoStock, Venta, User];
const SELLER = { _id: new Types.ObjectId(), nombre: 'Carlos' };

let store;

before(async () => {
  await connect();
  await createCollections(MODELS);
  await ensureOrderCounter();
});
after(disconnect);

beforeEach(async () => {
  await Promise.all([Producto, Pedido, CartItem, Inventario, MovimientoStock, Venta, User].map((Model) => Model.deleteMany({})));
  store = await inventoryService.getMainStore();
});

const productWithStock = async (stock, price = 1500) => {
  const producto = await Producto.create({ name: `Producto ${new Types.ObjectId()}`, price, stock, capacity: '500ml', category: 'Ceras' });
  await withTransaction(Producto, (session) =>
    inventoryService.setMainStock([{ productId: producto._id, cantidad: stock }], { session, motivo: 'Test' })
  );
  return producto;
};

const sell = (lineas, medioPago = 'efectivo', clienteId) =>
  ventaService.create({ sucursal: store, vendedor: SELLER, lineas, medioPago, clienteId });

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

test('the catalog for the sales screen shows the store stock and the wholesale price', async () => {
  const cera = await productWithStock(4);
  await Producto.updateOne({ _id: cera._id }, { precioMayorista: 1000 });

  const catalog = await ventaService.listCatalog(store._id);

  const row = catalog.find((p) => String(p._id) === String(cera._id));
  assert.equal(row.stock, 4);
  // Lets the screen preview a mayorista sale (the server prices it anyway)
  assert.equal(row.precioMayorista, 1000);
});

test('a client registered at the store is a minorista web account, found by phone, and cannot be registered twice', async (t) => {
  const invites = [];
  t.mock.method(passwordResetService, 'sendInviteMail', async (user, options) => invites.push(options));

  const { cliente, inviteSent } = await clienteService.create({ name: 'Caro', phone: '+5491145678901', email: 'Caro@Mail.com' });

  assert.equal(inviteSent, true);
  assert.deepEqual(invites, [{ days: 7 }]);
  const saved = await User.findById(cliente._id).lean();
  assert.equal(saved.role, 'minorista');
  assert.equal(saved.email, 'caro@mail.com');
  assert.match(saved.password, /^\$2[aby]\$/);
  assert.deepEqual((await clienteService.search('4567 8901')).map((c) => c.name), ['Caro']);
  await assert.rejects(clienteService.create({ name: 'Otra', phone: '+5491100000000', email: 'caro@mail.com' }), {
    code: 'CLIENT_EXISTS',
  });
});

test('a sale to a mayorista client is priced at the wholesale price and keeps the client', async () => {
  const cera = await productWithStock(5, 1500);
  await Producto.updateOne({ _id: cera._id }, { precioMayorista: 1000 });
  const taller = await User.create({ email: 'taller@mail.com', password: 'secreto123', name: 'Taller', role: 'mayorista' });

  const venta = await sell([{ productId: cera._id, cantidad: 2 }], 'transferencia', taller._id);

  assert.equal(venta.lineas[0].precioUnitario, 1000);
  assert.equal(venta.total, 2000);
  assert.equal(String(venta.cliente), String(taller._id));
  assert.equal(venta.clienteNombre, 'Taller');
});

// ---------- web orders closed at the store (U6) ----------

const webOrder = async (producto, cantidad = 1) =>
  pedidoService.createForUser(
    { _id: new Types.ObjectId(), phone: '+5491145678901', role: 'minorista' },
    { productos: [{ productId: producto._id, cantidad }] }
  );

test('closing a web order at the store consumes its reservation: no stock moves and a linked sale is saved', async () => {
  const cera = await productWithStock(5);
  const pedido = await webOrder(cera, 2);

  assert.deepEqual((await ventaService.listWebOrders(store)).map((o) => String(o._id)), [String(pedido._id)]);
  const venta = await ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'transferencia' });

  const state = await stockOf(cera._id);
  assert.equal(state.cantidad, 3);
  assert.equal(state.mirror, 3);
  assert.deepEqual(state.movements.map((m) => m.tipo), ['reserva']);
  const closed = await Pedido.findById(pedido._id).lean();
  assert.equal(closed.estado, 'Completado');
  assert.equal(String(closed.venta), String(venta._id));
  assert.equal(String(venta.pedidoOrigen), String(pedido._id));
  assert.equal(venta.total, pedido.total);
  assert.deepEqual(await ventaService.listWebOrders(store), []);

  // The admin can no longer move it (that would give the stock back under a sale)
  await assert.rejects(pedidoService.changeStatus(pedido._id, 'Cancelado'), { code: 'ORDER_CLOSED_AT_STORE' });
  assert.equal((await stockOf(cera._id)).cantidad, 3);
});

test('two closes of the same web order at once: exactly one sale, the reservation consumed once', async () => {
  const cera = await productWithStock(5);
  const pedido = await webOrder(cera, 1);
  const closeIt = () => ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'efectivo' });

  const results = await Promise.allSettled([closeIt(), closeIt(), closeIt()]);

  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  for (const { reason } of results.filter((r) => r.status === 'rejected')) {
    assert.ok(['ORDER_CHANGED', 'ORDER_NOT_PENDING'].includes(reason.code) || isTransientTransactionError(reason), String(reason.code));
  }
  assert.equal(await Venta.countDocuments({ pedidoOrigen: pedido._id }), 1);
  assert.equal((await stockOf(cera._id)).cantidad, 4);
});

test('a close racing an admin cancel: one wins, and the stock matches the winner', async () => {
  const cera = await productWithStock(5);
  const pedido = await webOrder(cera, 2);

  const [closeResult, cancelResult] = await Promise.allSettled([
    ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'efectivo' }),
    pedidoService.changeStatus(pedido._id, 'Cancelado'),
  ]);

  const final = await Pedido.findById(pedido._id).lean();
  const sales = await Venta.countDocuments({ pedidoOrigen: pedido._id });
  const { cantidad } = await stockOf(cera._id);
  if (final.estado === 'Completado') {
    assert.equal(closeResult.status, 'fulfilled');
    assert.equal(cancelResult.status, 'rejected');
    assert.equal(sales, 1);
    assert.equal(cantidad, 3);
  } else {
    assert.equal(final.estado, 'Cancelado');
    assert.equal(cancelResult.status, 'fulfilled');
    assert.equal(closeResult.status, 'rejected');
    assert.equal(sales, 0);
    assert.equal(cantidad, 5);
  }
});

test('a pending order from before reservations is not listed and cannot be closed at the store', async () => {
  const cera = await productWithStock(5);
  const legacy = await Pedido.create({
    usuario: new Types.ObjectId(),
    productos: [{ producto: cera._id, nombre: cera.name, cantidad: 1, precio: 1500 }],
    total: 1500,
  });

  assert.deepEqual(await ventaService.listWebOrders(store), []);
  await assert.rejects(
    ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: legacy._id, medioPago: 'efectivo' }),
    { code: 'ORDER_NOT_CLOSABLE' }
  );
  assert.equal(await Venta.countDocuments(), 0);
});

// ---------- deliveries (U7a) ----------

const ADDRESS = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena', indicaciones: 'Piso 2' };

test('a counter sale para enviar saves a pending delivery and a total that includes the shipping', async () => {
  const cera = await productWithStock(5, 1500);

  const venta = await ventaService.create({
    sucursal: store,
    vendedor: SELLER,
    lineas: [{ productId: cera._id, cantidad: 2 }],
    medioPago: 'efectivo',
    entrega: { direccion: ADDRESS },
    costoEnvio: 700,
  });

  const saved = await Venta.findById(venta._id).lean();
  assert.equal(saved.total, 3000 + 700);
  assert.equal(saved.costoEnvio, 700);
  assert.equal(saved.entrega.estado, 'pendiente');
  assert.deepEqual(saved.entrega.direccion, ADDRESS);
  assert.equal(saved.entrega.entregadoEn, null);
  // Stock moves like any sale
  assert.equal((await stockOf(cera._id)).cantidad, 3);

  const [pending] = await ventaService.listDeliveries(store);
  assert.equal(String(pending._id), String(venta._id));
  assert.equal(pending.origen, 'local');
  assert.deepEqual(pending.direccion, ADDRESS);
});

test('a counter sale (no delivery) is never listed as a delivery and cannot be marked delivered', async () => {
  const cera = await productWithStock(5);
  const venta = await sell([{ productId: cera._id, cantidad: 1 }]);

  assert.deepEqual(await ventaService.listDeliveries(store), []);
  await assert.rejects(ventaService.markDelivered({ sucursal: store, vendedor: SELLER, ventaId: venta._id }), {
    statusCode: 404,
    code: 'DELIVERY_NOT_FOUND',
  });
});

test('closing an envio web order creates a pending delivery with the order address and the shipping cost', async () => {
  const cera = await productWithStock(5, 1500);
  const pedido = await pedidoService.createForUser(
    { _id: new Types.ObjectId(), phone: '+5491145678901', role: 'minorista' },
    { productos: [{ productId: cera._id, cantidad: 2 }], tipoEntrega: 'envio', direccion: ADDRESS }
  );
  assert.equal(pedido.tipoEntrega, 'envio');

  const [listed] = await ventaService.listWebOrders(store);
  assert.equal(listed.tipoEntrega, 'envio');
  assert.deepEqual(listed.direccionEnvio, ADDRESS);

  const venta = await ventaService.closeWebOrder({
    sucursal: store,
    vendedor: SELLER,
    pedidoId: pedido._id,
    medioPago: 'transferencia',
    costoEnvio: 900,
  });

  const saved = await Venta.findById(venta._id).lean();
  assert.equal(saved.entrega.estado, 'pendiente');
  assert.deepEqual(saved.entrega.direccion, ADDRESS);
  assert.equal(saved.costoEnvio, 900);
  assert.equal(saved.total, 3000 + 900);
  const closed = await Pedido.findById(pedido._id).lean();
  assert.equal(closed.estado, 'Completado');
  assert.equal(closed.costoEnvio, 900);
  assert.equal(closed.total, 3000);
  // The reservation is consumed, not taken again
  const state = await stockOf(cera._id);
  assert.equal(state.cantidad, 3);
  assert.deepEqual(state.movements.map((m) => m.tipo), ['reserva']);

  const [pending] = await ventaService.listDeliveries(store);
  assert.equal(pending.origen, 'web');
  assert.equal(pending.numeroPedido, pedido.numeroPedido);
  assert.equal(pending.telefono, '+5491145678901');
  assert.deepEqual(pending.direccion, ADDRESS);
});

test('closing a retiro web order still creates a plain sale: no delivery, no shipping', async () => {
  const cera = await productWithStock(5, 1500);
  const pedido = await webOrder(cera, 1);

  const venta = await ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'efectivo' });

  const saved = await Venta.findById(venta._id).lean();
  assert.equal(saved.entrega, null);
  assert.equal(saved.costoEnvio, 0);
  assert.equal(saved.total, pedido.total);
  assert.deepEqual(await ventaService.listDeliveries(store), []);
});

test('a delivery is marked delivered once: three parallel calls give one winner, the rest 409', async () => {
  const cera = await productWithStock(5);
  const venta = await ventaService.create({
    sucursal: store,
    vendedor: SELLER,
    lineas: [{ productId: cera._id, cantidad: 1 }],
    medioPago: 'efectivo',
    entrega: { direccion: ADDRESS },
  });
  const mark = (nombre) => ventaService.markDelivered({ sucursal: store, vendedor: { _id: SELLER._id, nombre }, ventaId: venta._id });

  const results = await Promise.allSettled([mark('Carlos'), mark('Ana'), mark('Luis')]);

  const winners = results.filter((r) => r.status === 'fulfilled');
  assert.equal(winners.length, 1);
  for (const { reason } of results.filter((r) => r.status === 'rejected')) {
    assert.equal(reason.code, 'DELIVERY_ALREADY_DONE');
    assert.equal(reason.statusCode, 409);
  }
  const saved = await Venta.findById(venta._id).lean();
  assert.equal(saved.entrega.estado, 'entregado');
  // The recorded seller and date are the winner's, never overwritten
  assert.equal(saved.entrega.entregadoPor, winners[0].value.entrega.entregadoPor);
  assert.ok(saved.entrega.entregadoEn instanceof Date);
  assert.deepEqual(await ventaService.listDeliveries(store), []);
});

test("another store's delivery cannot be listed or marked delivered", async () => {
  const cera = await productWithStock(5);
  const venta = await ventaService.create({
    sucursal: store,
    vendedor: SELLER,
    lineas: [{ productId: cera._id, cantidad: 1 }],
    medioPago: 'efectivo',
    entrega: { direccion: ADDRESS },
  });
  const other = { _id: new Types.ObjectId(), nombre: 'Sucursal Norte', principal: false };

  assert.deepEqual(await ventaService.listDeliveries(other), []);
  await assert.rejects(ventaService.markDelivered({ sucursal: other, vendedor: SELLER, ventaId: venta._id }), {
    code: 'DELIVERY_NOT_FOUND',
  });
  assert.equal((await Venta.findById(venta._id).lean()).entrega.estado, 'pendiente');
});

test('a web order from before deliveries (no delivery fields) is listed as a retiro and closes as before', async () => {
  const cera = await productWithStock(5);
  const pedido = await webOrder(cera, 1);
  await Pedido.collection.updateOne({ _id: pedido._id }, { $unset: { tipoEntrega: '', costoEnvio: '', direccionEnvio: '' } });

  const [listed] = await ventaService.listWebOrders(store);
  assert.equal(listed.tipoEntrega, 'retiro');
  assert.equal(listed.direccionEnvio, null);

  const venta = await ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'efectivo' });
  assert.equal(venta.entrega, null);
  assert.equal(venta.total, pedido.total);
});

// ---------- daily summary (U8) ----------

const resumenVentasService = require('../services/resumen-ventas.service');

test('the daily summary counts a web order closed at the store once, and only the sales of that Argentina day', async () => {
  const producto = await productWithStock(10, 1000);
  const ANA = { _id: new Types.ObjectId(), nombre: 'Ana' };
  await sell([{ productId: producto._id, cantidad: 2 }], 'efectivo');
  await ventaService.create({ sucursal: store, vendedor: ANA, lineas: [{ productId: producto._id, cantidad: 1 }], medioPago: 'debito' });
  const pedido = await webOrder(producto, 3);
  await ventaService.closeWebOrder({ sucursal: store, vendedor: SELLER, pedidoId: pedido._id, medioPago: 'transferencia' });
  // A sale from the day before (Argentina) must not count
  const yesterday = await sell([{ productId: producto._id, cantidad: 1 }], 'efectivo');
  await Venta.collection.updateOne({ _id: yesterday._id }, { $set: { createdAt: new Date(Date.now() - 2 * 24 * 60 * 60 * 1000) } });

  const resumen = await resumenVentasService.daily({ sucursalId: String(store._id) });

  assert.equal(resumen.cantidadVentas, 3);
  assert.equal(resumen.total, 6000);
  assert.deepEqual(resumen.mostrador, { cantidad: 2, total: 3000 });
  assert.deepEqual(resumen.pedidosWeb, { cantidad: 1, total: 3000 });
  assert.deepEqual(
    resumen.porMedioPago.filter((m) => m.cantidad > 0).map((m) => [m.medioPago, m.total]),
    [['efectivo', 2000], ['transferencia', 3000], ['debito', 1000]]
  );
  assert.deepEqual(resumen.porVendedor.map((v) => [v.nombre, v.cantidad, v.total]), [['Carlos', 2, 5000], ['Ana', 1, 1000]]);
});
