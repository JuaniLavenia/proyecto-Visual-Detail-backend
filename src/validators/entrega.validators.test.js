const { test } = require('node:test');
const assert = require('node:assert/strict');

const {
  normalizeAddress,
  sameAddress,
  isValidShippingCost,
  isTipoEntrega,
  MAX_CALLE_LENGTH,
  MAX_CIUDAD_LENGTH,
  MAX_INDICACIONES_LENGTH,
  MAX_COSTO_ENVIO,
} = require('./entrega.validators');

test('normalizeAddress trims, collapses spaces and keeps only street, city and notes', () => {
  assert.deepEqual(
    normalizeAddress({ calle: '  Av. Mate   de Luna 1234 ', ciudad: ' San Miguel de Tucumán ', indicaciones: ' Piso 2, timbre B ', extra: 'x' }),
    { calle: 'Av. Mate de Luna 1234', ciudad: 'San Miguel de Tucumán', indicaciones: 'Piso 2, timbre B' }
  );
});

test('normalizeAddress drops empty notes and accepts a missing notes field', () => {
  assert.deepEqual(normalizeAddress({ calle: 'Lamadrid 50', ciudad: 'Yerba Buena', indicaciones: '   ' }), {
    calle: 'Lamadrid 50',
    ciudad: 'Yerba Buena',
  });
  assert.deepEqual(normalizeAddress({ calle: 'Lamadrid 50', ciudad: 'Yerba Buena' }), {
    calle: 'Lamadrid 50',
    ciudad: 'Yerba Buena',
  });
});

test('normalizeAddress refuses anything that is not a complete address of real strings', () => {
  const ok = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' };
  for (const value of [
    null,
    undefined,
    'Lamadrid 50',
    [],
    [ok],
    {},
    { calle: 'Lamadrid 50' },
    { ciudad: 'Yerba Buena' },
    { ...ok, calle: '   ' },
    { ...ok, ciudad: '' },
    { ...ok, calle: 1234 },
    { ...ok, calle: ['Lamadrid 50'] },
    { ...ok, ciudad: { $ne: '' } },
    { ...ok, indicaciones: 12 },
    { ...ok, calle: 'a'.repeat(MAX_CALLE_LENGTH + 1) },
    { ...ok, ciudad: 'a'.repeat(MAX_CIUDAD_LENGTH + 1) },
    { ...ok, indicaciones: 'a'.repeat(MAX_INDICACIONES_LENGTH + 1) },
  ]) {
    assert.equal(normalizeAddress(value), null, JSON.stringify(value));
  }
});

test('normalizeAddress accepts the maximum lengths', () => {
  const value = {
    calle: 'a'.repeat(MAX_CALLE_LENGTH),
    ciudad: 'b'.repeat(MAX_CIUDAD_LENGTH),
    indicaciones: 'c'.repeat(MAX_INDICACIONES_LENGTH),
  };
  assert.deepEqual(normalizeAddress(value), value);
});

test('sameAddress compares the three fields, treating missing notes as empty', () => {
  const a = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' };
  assert.equal(sameAddress(a, { ...a, indicaciones: '' }), true);
  assert.equal(sameAddress(a, { ...a, indicaciones: 'Piso 1' }), false);
  assert.equal(sameAddress(a, { ...a, ciudad: 'Tafí Viejo' }), false);
  assert.equal(sameAddress(a, null), false);
  assert.equal(sameAddress(null, null), false);
});

test('isValidShippingCost takes real numbers from 0 to the maximum only', () => {
  for (const value of [0, 1500, 1500.5, MAX_COSTO_ENVIO]) assert.equal(isValidShippingCost(value), true, String(value));
  for (const value of [-1, MAX_COSTO_ENVIO + 1, '1500', ['1500'], null, undefined, NaN, Infinity, true]) {
    assert.equal(isValidShippingCost(value), false, String(value));
  }
});

test('isTipoEntrega takes the two delivery types as strings only', () => {
  assert.equal(isTipoEntrega('retiro'), true);
  assert.equal(isTipoEntrega('envio'), true);
  for (const value of ['Envio', 'delivery', ['envio'], null, undefined, 1]) assert.equal(isTipoEntrega(value), false);
});

// ---------- the models that store it ----------

const Pedido = require('../models/Order');
const Venta = require('../models/Venta');
const User = require('../models/User');

const SAMPLE = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' };

test('a user without address, a legacy order and a counter sale are valid and read as before', () => {
  const user = new User({ email: 'a@mail.com', password: 'x' });
  assert.equal(user.direccion, undefined);

  const pedido = new Pedido({ usuario: user._id });
  assert.equal(pedido.tipoEntrega, 'retiro');
  assert.equal(pedido.direccionEnvio, undefined);
  assert.equal(pedido.costoEnvio, 0);
  assert.equal(pedido.validateSync(), undefined);
});

test('an order and a user keep an address snapshot, and refuse an invalid type, address or cost', () => {
  const pedido = new Pedido({ usuario: new User()._id, tipoEntrega: 'envio', direccionEnvio: SAMPLE, costoEnvio: 500 });
  assert.equal(pedido.validateSync(), undefined);
  assert.deepEqual(pedido.direccionEnvio.toObject(), SAMPLE);

  assert.ok(new Pedido({ usuario: new User()._id, tipoEntrega: 'drone' }).validateSync().errors.tipoEntrega);
  assert.ok(new Pedido({ usuario: new User()._id, costoEnvio: -1 }).validateSync().errors.costoEnvio);
  assert.ok(new Pedido({ usuario: new User()._id, direccionEnvio: { calle: 'Lamadrid 50' } }).validateSync());
  assert.ok(new User({ email: 'a@mail.com', password: 'x', direccion: { ciudad: 'Yerba Buena' } }).validateSync());
});

test('a sale defaults to no delivery and no shipping, and validates a pending delivery', () => {
  const base = {
    numeroVenta: 1,
    sucursal: new User()._id,
    vendedor: new User()._id,
    vendedorNombre: 'Carlos',
    lineas: [{ producto: new User()._id, nombre: 'Cera', precioUnitario: 1, cantidad: 1, subtotal: 1 }],
    total: 1,
    medioPago: 'efectivo',
  };
  const counter = new Venta(base);
  assert.equal(counter.entrega, null);
  assert.equal(counter.costoEnvio, 0);
  assert.equal(counter.validateSync(), undefined);

  const delivery = new Venta({ ...base, costoEnvio: 500, entrega: { direccion: SAMPLE } });
  assert.equal(delivery.validateSync(), undefined);
  assert.equal(delivery.entrega.estado, 'pendiente');
  assert.equal(delivery.entrega.entregadoEn, null);

  assert.ok(new Venta({ ...base, entrega: { direccion: SAMPLE, estado: 'perdido' } }).validateSync());
  assert.ok(new Venta({ ...base, entrega: {} }).validateSync());
  assert.ok(new Venta({ ...base, costoEnvio: -1 }).validateSync());
});
