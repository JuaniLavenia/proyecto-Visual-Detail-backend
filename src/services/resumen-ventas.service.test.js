const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../test-helpers/test-env');

const Venta = require('../models/Venta');
const Sucursal = require('../models/Sucursal');
const resumenVentasService = require('./resumen-ventas.service');

const restorers = [];
const stub = (obj, key, impl) => {
  const original = obj[key];
  obj[key] = impl;
  restorers.push(() => {
    obj[key] = original;
  });
};
afterEach(() => {
  while (restorers.length) restorers.pop()();
});

const MAIN = { _id: '64b7f0c2a1b2c3d4e5f60801', nombre: 'Local principal', principal: true };
const OTHER = { _id: '64b7f0c2a1b2c3d4e5f60802', nombre: 'Local centro', principal: false };
const CARLOS = '64b7f0c2a1b2c3d4e5f60901';
const ANA = '64b7f0c2a1b2c3d4e5f60902';
const PEDIDO = '64b7f0c2a1b2c3d4e5f60a01';

const lean = (value) => ({ lean: async () => value });

const stubStores = (...stores) => {
  const calls = [];
  stub(Sucursal, 'findOne', (filter) => {
    calls.push(filter);
    const found = stores.find((store) =>
      filter._id ? String(store._id) === String(filter._id) : store.principal === filter.principal
    );
    return lean(found || null);
  });
  return calls;
};

const stubSales = (sales) => {
  const calls = [];
  stub(Venta, 'find', (filter, projection) => {
    calls.push({ filter, projection });
    return lean(sales);
  });
  return calls;
};

const sale = (overrides) => ({
  vendedor: CARLOS,
  vendedorNombre: 'Carlos',
  total: 1000,
  costoEnvio: 0,
  medioPago: 'efectivo',
  pedidoOrigen: null,
  ...overrides,
});

test('daily totals the day of a store: count, total, shipping, counter vs web orders, by payment method and by seller', async () => {
  stubStores(MAIN, OTHER);
  const finds = stubSales([
    sale({ total: 1000 }),
    sale({ total: 2500, costoEnvio: 500, medioPago: 'transferencia' }),
    sale({ vendedor: ANA, vendedorNombre: 'Ana', total: 4000, medioPago: 'debito', pedidoOrigen: PEDIDO }),
    sale({ vendedor: ANA, vendedorNombre: 'Ana', total: 300.1, medioPago: 'efectivo' }),
  ]);

  const resumen = await resumenVentasService.daily({ sucursalId: OTHER._id, fecha: '2026-12-14' });

  assert.deepEqual(resumen, {
    sucursal: { _id: OTHER._id, nombre: 'Local centro' },
    fecha: '2026-12-14',
    cantidadVentas: 4,
    total: 7800.1,
    envios: 500,
    mostrador: { cantidad: 3, total: 3800.1 },
    pedidosWeb: { cantidad: 1, total: 4000 },
    porMedioPago: [
      { medioPago: 'efectivo', cantidad: 2, total: 1300.1 },
      { medioPago: 'transferencia', cantidad: 1, total: 2500 },
      { medioPago: 'debito', cantidad: 1, total: 4000 },
      { medioPago: 'credito', cantidad: 0, total: 0 },
      { medioPago: 'mercadopago', cantidad: 0, total: 0 },
    ],
    porVendedor: [
      { vendedor: ANA, nombre: 'Ana', cantidad: 2, total: 4300.1 },
      { vendedor: CARLOS, nombre: 'Carlos', cantidad: 2, total: 3500 },
    ],
  });
  // Only the requested store, on the Argentina day (UTC-3): 03:00 UTC to 03:00 UTC
  assert.equal(finds.length, 1);
  assert.deepEqual(finds[0].filter, {
    sucursal: OTHER._id,
    createdAt: { $gte: new Date('2026-12-14T03:00:00.000Z'), $lt: new Date('2026-12-15T03:00:00.000Z') },
  });
});

test('daily with no sales returns zeros and every payment method', async () => {
  stubStores(MAIN);
  stubSales([]);

  const resumen = await resumenVentasService.daily({ sucursalId: MAIN._id, fecha: '2026-12-01' });

  assert.equal(resumen.cantidadVentas, 0);
  assert.equal(resumen.total, 0);
  assert.equal(resumen.envios, 0);
  assert.deepEqual(resumen.mostrador, { cantidad: 0, total: 0 });
  assert.deepEqual(resumen.pedidosWeb, { cantidad: 0, total: 0 });
  assert.deepEqual(resumen.porMedioPago.map((m) => [m.medioPago, m.cantidad, m.total]), [
    ['efectivo', 0, 0],
    ['transferencia', 0, 0],
    ['debito', 0, 0],
    ['credito', 0, 0],
    ['mercadopago', 0, 0],
  ]);
  assert.deepEqual(resumen.porVendedor, []);
});

test('daily defaults to the main store and to today in Argentina', async () => {
  const storeFilters = stubStores(OTHER, MAIN);
  const finds = stubSales([]);
  // 01:30 UTC on Dec 15 is still Dec 14 in Argentina
  const now = new Date('2026-12-15T01:30:00.000Z');

  const resumen = await resumenVentasService.daily({}, { now });

  assert.deepEqual(storeFilters, [{ principal: true }]);
  assert.equal(resumen.sucursal.nombre, 'Local principal');
  assert.equal(resumen.fecha, '2026-12-14');
  assert.deepEqual(finds[0].filter.createdAt, {
    $gte: new Date('2026-12-14T03:00:00.000Z'),
    $lt: new Date('2026-12-15T03:00:00.000Z'),
  });
});

test('daily answers 404 STORE_NOT_FOUND for an unknown store, or when there is no main store, and reads no sales', async () => {
  stubStores(MAIN);
  const finds = stubSales([sale({})]);

  await assert.rejects(resumenVentasService.daily({ sucursalId: OTHER._id, fecha: '2026-12-14' }), {
    statusCode: 404,
    code: 'STORE_NOT_FOUND',
    message: 'Sucursal no encontrada',
  });

  stubStores();
  await assert.rejects(resumenVentasService.daily({ fecha: '2026-12-14' }), { statusCode: 404, code: 'STORE_NOT_FOUND' });
  assert.equal(finds.length, 0);
});

test('daily treats a sale without costoEnvio (before deliveries) as no shipping', async () => {
  stubStores(MAIN);
  const legacy = sale({ total: 1200 });
  delete legacy.costoEnvio;
  stubSales([legacy]);

  const resumen = await resumenVentasService.daily({ sucursalId: MAIN._id, fecha: '2026-12-14' });

  assert.equal(resumen.total, 1200);
  assert.equal(resumen.envios, 0);
});
