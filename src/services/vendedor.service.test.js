const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../test-helpers/test-env');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');

const config = require('../config');
const Vendedor = require('../models/Vendedor');
const Sucursal = require('../models/Sucursal');
const vendedorService = require('./vendedor.service');

const { MAX_PIN_ATTEMPTS, PIN_LOCK_MS } = vendedorService;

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

const NOW = Date.parse('2026-12-10T12:00:00Z');
const STORE = 'store-1';
const USER = 'user-1';
const SELLER = 'seller-1';
// Low cost keeps the tests fast; the service hashes with its own cost
const PIN_HASH = bcrypt.hashSync('1234', 4);

const lean = (value) => ({ lean: async () => value });

/**
 * In-memory seller that honours the conditional reservation filter the
 * service sends (not locked, attempts under the limit).
 */
const fakeSeller = (state = {}) => {
  const seller = { _id: SELLER, nombre: 'Carlos', pinHash: PIN_HASH, intentosFallidos: 0, bloqueadoHasta: null, ...state };
  const calls = [];
  stub(Vendedor, 'findOneAndUpdate', (filter, update) => {
    calls.push(['reserve', filter, update]);
    const notLocked = !seller.bloqueadoHasta || seller.bloqueadoHasta.getTime() <= filter.$or[1].bloqueadoHasta.$lte.getTime();
    if (filter._id !== seller._id || !notLocked || seller.intentosFallidos >= filter.intentosFallidos.$not.$gte) {
      return lean(null);
    }
    seller.intentosFallidos += update.$inc.intentosFallidos;
    return lean({ ...seller });
  });
  stub(Vendedor, 'findOne', (filter) => {
    calls.push(['findOne', filter]);
    return lean(filter._id === seller._id ? { _id: seller._id, bloqueadoHasta: seller.bloqueadoHasta } : null);
  });
  stub(Vendedor, 'updateOne', async (filter, update) => {
    calls.push(['updateOne', filter, update]);
    Object.assign(seller, update.$set);
  });
  return { seller, calls };
};

const select = (pin, overrides = {}) =>
  vendedorService.selectSeller({ sucursalId: STORE, userId: USER, vendedorId: SELLER, pin, now: NOW, ...overrides });

test('a right PIN returns a seller token bound to the store account and store, and clears failures', async () => {
  const { seller } = fakeSeller({ intentosFallidos: 2 });

  const result = await select('1234');

  assert.deepEqual(result.vendedor, { _id: SELLER, nombre: 'Carlos' });
  const claims = jwt.verify(result.token, config.get('jwt.secret'));
  assert.equal(claims.type, 'seller');
  assert.equal(claims.uid, USER);
  assert.equal(claims.sid, STORE);
  assert.equal(claims.vid, SELLER);
  assert.equal(claims.exp - claims.iat, 12 * 60 * 60);
  assert.equal(seller.intentosFallidos, 0);
  assert.equal(seller.bloqueadoHasta, null);
});

test('the reservation only matches an active seller of this store', async () => {
  const { calls } = fakeSeller();

  await select('1234');

  const [, filter] = calls[0];
  assert.equal(filter._id, SELLER);
  assert.equal(filter.sucursales, STORE);
  assert.equal(filter.activo, true);
  assert.deepEqual(filter.intentosFallidos, { $not: { $gte: MAX_PIN_ATTEMPTS } });
});

test('a wrong PIN answers 400 INVALID_PIN with the attempts left', async () => {
  const { seller } = fakeSeller();

  await assert.rejects(select('9999'), {
    statusCode: 400,
    code: 'INVALID_PIN',
    message: `PIN incorrecto. Te quedan ${MAX_PIN_ATTEMPTS - 1} intento(s)`,
  });
  assert.equal(seller.intentosFallidos, 1);
});

test(`the ${MAX_PIN_ATTEMPTS}th wrong PIN in a row locks the seller for 15 minutes`, async () => {
  const { seller } = fakeSeller();

  for (let i = 1; i < MAX_PIN_ATTEMPTS; i += 1) {
    await assert.rejects(select('9999'), { code: 'INVALID_PIN' });
  }
  await assert.rejects(select('9999'), {
    statusCode: 429,
    code: 'PIN_LOCKED',
    message: 'PIN bloqueado por demasiados intentos. Probá de nuevo en 15 minuto(s)',
  });
  assert.equal(seller.bloqueadoHasta.getTime(), NOW + PIN_LOCK_MS);
  assert.equal(seller.intentosFallidos, 0);
});

test('a locked seller is refused without checking the PIN, even the right one', async () => {
  fakeSeller({ bloqueadoHasta: new Date(NOW + 5 * 60 * 1000) });
  const compare = [];
  stub(bcrypt, 'compare', async (...args) => {
    compare.push(args);
    return true;
  });

  await assert.rejects(select('1234'), {
    code: 'PIN_LOCKED',
    message: 'PIN bloqueado por demasiados intentos. Probá de nuevo en 5 minuto(s)',
  });
  assert.equal(compare.length, 0);
});

test('the lock ends after 15 minutes', async () => {
  fakeSeller({ bloqueadoHasta: new Date(NOW) });

  const result = await select('1234');

  assert.equal(result.vendedor.nombre, 'Carlos');
});

test('parallel guesses never check more PINs than the attempts allowed', async () => {
  fakeSeller();
  let compared = 0;
  stub(bcrypt, 'compare', async () => {
    compared += 1;
    await new Promise((resolve) => setImmediate(resolve));
    return false;
  });

  const results = await Promise.allSettled(Array.from({ length: 12 }, () => select('9999')));

  assert.equal(compared, MAX_PIN_ATTEMPTS);
  assert.ok(results.every((r) => r.status === 'rejected'));
  assert.equal(results.filter((r) => r.reason.code === 'PIN_LOCKED').length, 12 - MAX_PIN_ATTEMPTS + 1);
});

test('an unknown, inactive or other-store seller answers 404 VENDEDOR_NOT_FOUND', async () => {
  fakeSeller();

  await assert.rejects(select('1234', { vendedorId: 'someone-else' }), { statusCode: 404, code: 'VENDEDOR_NOT_FOUND' });
});

test('verifySellerToken only accepts a seller token for the same store account and store', () => {
  const secret = config.get('jwt.secret');
  const sign = (claims, expiresIn = '1h') => jwt.sign({ type: 'seller', uid: USER, sid: STORE, vid: SELLER, ...claims }, secret, { expiresIn });
  const ctx = { userId: USER, sucursalId: STORE };

  assert.equal(vendedorService.verifySellerToken(sign({}), ctx).vid, SELLER);
  assert.equal(vendedorService.verifySellerToken(undefined, ctx), null);
  assert.equal(vendedorService.verifySellerToken('garbage', ctx), null);
  assert.equal(vendedorService.verifySellerToken(sign({}, '-1s'), ctx), null);
  assert.equal(vendedorService.verifySellerToken(sign({ type: 'access' }), ctx), null);
  assert.equal(vendedorService.verifySellerToken(sign({ uid: 'other' }), ctx), null);
  assert.equal(vendedorService.verifySellerToken(sign({ sid: 'other' }), ctx), null);
  assert.equal(vendedorService.verifySellerToken(jwt.sign({ type: 'seller', uid: USER, sid: STORE }, 'wrong-secret'), ctx), null);
});

test('create hashes the PIN, defaults to the main store and never returns the hash', async () => {
  const created = [];
  stub(Sucursal, 'findOne', () => lean({ _id: 'main' }));
  stub(Vendedor, 'create', async (doc) => {
    created.push(doc);
    return { toObject: () => ({ _id: SELLER, activo: true, ...doc }) };
  });

  const result = await vendedorService.create({ nombre: 'Carlos', pin: '0042' });

  assert.ok(await bcrypt.compare('0042', created[0].pinHash));
  assert.deepEqual(created[0].sucursales, ['main']);
  assert.equal(result.pinHash, undefined);
  assert.equal(result.nombre, 'Carlos');
});

test('create refuses a store that does not exist', async () => {
  stub(Sucursal, 'countDocuments', async () => 0);
  stub(Vendedor, 'create', async () => assert.fail('must not create'));

  await assert.rejects(vendedorService.create({ nombre: 'Carlos', pin: '1234', sucursales: ['64b7f0c2a1b2c3d4e5f60801'] }), {
    statusCode: 400,
    code: 'SUCURSAL_NOT_FOUND',
  });
});

test('a new PIN from the admin also unlocks the seller', async () => {
  const updates = [];
  stub(Vendedor, 'findByIdAndUpdate', (id, update, options) => {
    updates.push([id, update, options]);
    return lean({ _id: id, nombre: 'Carlos' });
  });

  await vendedorService.update(SELLER, { pin: '5678' });

  const [[, { $set }, options]] = updates;
  assert.ok(await bcrypt.compare('5678', $set.pinHash));
  assert.equal($set.intentosFallidos, 0);
  assert.equal($set.bloqueadoHasta, null);
  assert.ok(!options.projection.includes('pinHash'));
});

test('update answers 404 for an unknown seller', async () => {
  stub(Vendedor, 'findByIdAndUpdate', () => lean(null));

  await assert.rejects(vendedorService.update(SELLER, { activo: false }), { statusCode: 404, code: 'VENDEDOR_NOT_FOUND' });
});
