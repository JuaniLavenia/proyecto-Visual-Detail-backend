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

// ---------- the admin's own seller ("Soy yo") ----------

const ADMIN = '64b7f0c2a1b2c3d4e5f60701';
const OTHER_ADMIN = '64b7f0c2a1b2c3d4e5f60702';
const SELLER_ID = '64b7f0c2a1b2c3d4e5f60901';

/** In-memory sellers honouring the filters linkToUser and unlinkFromUser send */
const fakeSellers = (...rows) => {
  const sellers = rows.map((row) => ({ activo: true, ...row }));
  const matches = (seller, filter) =>
    Object.entries(filter).every(([key, cond]) => {
      const value = seller[key] ?? null;
      if (cond && typeof cond === 'object' && '$in' in cond) return cond.$in.some((c) => String(c) === String(value));
      if (cond && typeof cond === 'object' && '$ne' in cond) return String(value) !== String(cond.$ne);
      return String(value) === String(cond);
    });
  const writes = [];
  stub(Vendedor, 'findOne', (filter) => lean(sellers.find((s) => matches(s, filter)) || null));
  stub(Vendedor, 'updateMany', async (filter, update) => {
    writes.push(['updateMany', filter, update]);
    sellers.filter((s) => matches(s, filter)).forEach((s) => Object.assign(s, update.$set));
    return {};
  });
  stub(Vendedor, 'updateOne', async (filter, update) => {
    writes.push(['updateOne', filter, update]);
    const seller = sellers.find((s) => matches(s, filter));
    if (seller) Object.assign(seller, update.$set);
    return { modifiedCount: seller ? 1 : 0 };
  });
  stub(Vendedor, 'findOneAndUpdate', (filter, update) => {
    writes.push(['findOneAndUpdate', filter, update]);
    const seller = sellers.find((s) => matches(s, filter));
    if (seller) Object.assign(seller, update.$set);
    return lean(seller ? { ...seller } : null);
  });
  return { sellers, writes };
};

test('linkToUser links an active seller to the admin and unlinks the seller that admin had before', async () => {
  const { sellers } = fakeSellers(
    { _id: SELLER_ID, nombre: 'Juani' },
    { _id: 'seller-old', nombre: 'Viejo', usuario: ADMIN }
  );

  const linked = await vendedorService.linkToUser(SELLER_ID, ADMIN);

  assert.equal(String(linked.usuario), ADMIN);
  assert.equal(linked.nombre, 'Juani');
  assert.equal(sellers.find((s) => s._id === 'seller-old').usuario, null);
  assert.equal(sellers.filter((s) => String(s.usuario) === ADMIN).length, 1);
});

test('linkToUser again on the same seller keeps it linked', async () => {
  fakeSellers({ _id: SELLER_ID, nombre: 'Juani', usuario: ADMIN });

  const linked = await vendedorService.linkToUser(SELLER_ID, ADMIN);

  assert.equal(String(linked.usuario), ADMIN);
});

test('linkToUser refuses a seller linked to another user (409 SELLER_ALREADY_LINKED) and writes nothing', async () => {
  const { sellers, writes } = fakeSellers(
    { _id: SELLER_ID, nombre: 'Ana', usuario: OTHER_ADMIN },
    { _id: 'seller-mine', nombre: 'Juani', usuario: ADMIN }
  );

  await assert.rejects(vendedorService.linkToUser(SELLER_ID, ADMIN), {
    statusCode: 409,
    code: 'SELLER_ALREADY_LINKED',
    message: 'Este vendedor ya está vinculado a otro usuario',
  });
  assert.deepEqual(writes, []);
  assert.equal(String(sellers.find((s) => s._id === 'seller-mine').usuario), ADMIN);
});

test('linkToUser answers 404 for an unknown or inactive seller', async () => {
  fakeSellers({ _id: SELLER_ID, nombre: 'Juani', activo: false });

  await assert.rejects(vendedorService.linkToUser(SELLER_ID, ADMIN), { statusCode: 404, code: 'VENDEDOR_NOT_FOUND' });
  await assert.rejects(vendedorService.linkToUser('64b7f0c2a1b2c3d4e5f60999', ADMIN), { statusCode: 404, code: 'VENDEDOR_NOT_FOUND' });
});

test('linkToUser turns a lost race on the one-seller-per-user index into 409 SELLER_ALREADY_LINKED', async () => {
  fakeSellers({ _id: SELLER_ID, nombre: 'Juani' });
  stub(Vendedor, 'findOneAndUpdate', () => ({
    lean: async () => {
      throw Object.assign(new Error('E11000 duplicate key'), { code: 11000 });
    },
  }));

  await assert.rejects(vendedorService.linkToUser(SELLER_ID, ADMIN), { statusCode: 409, code: 'SELLER_ALREADY_LINKED' });
});

test('linkToUser keeps the admin linked to their previous seller when the new one is taken meanwhile', async () => {
  const { sellers } = fakeSellers(
    { _id: SELLER_ID, nombre: 'Ana' },
    { _id: 'seller-mine', nombre: 'Juani', usuario: ADMIN }
  );
  // Another admin links "Ana" between the check and the link
  stub(Vendedor, 'findOneAndUpdate', () => {
    sellers[0].usuario = OTHER_ADMIN;
    return lean(null);
  });

  await assert.rejects(vendedorService.linkToUser(SELLER_ID, ADMIN), { statusCode: 409, code: 'SELLER_ALREADY_LINKED' });
  assert.equal(String(sellers.find((s) => s._id === 'seller-mine').usuario), ADMIN);
  assert.equal(String(sellers[0].usuario), OTHER_ADMIN);
});

test('unlinkFromUser unlinks only a seller linked to that admin', async () => {
  const { sellers } = fakeSellers(
    { _id: SELLER_ID, nombre: 'Juani', usuario: ADMIN },
    { _id: 'seller-ana', nombre: 'Ana', usuario: OTHER_ADMIN }
  );

  const unlinked = await vendedorService.unlinkFromUser(SELLER_ID, ADMIN);
  assert.equal(unlinked.usuario, null);

  await assert.rejects(vendedorService.unlinkFromUser('seller-ana', ADMIN), {
    statusCode: 404,
    code: 'SELLER_NOT_LINKED',
    message: 'Este vendedor no está vinculado a tu usuario',
  });
  assert.equal(String(sellers.find((s) => s._id === 'seller-ana').usuario), OTHER_ADMIN);
});

test('findLinkedActive returns the active seller linked to the user, never an inactive one', async () => {
  const filters = [];
  stub(Vendedor, 'findOne', (filter, projection) => {
    filters.push([filter, projection]);
    return lean({ _id: SELLER_ID, nombre: 'Juani' });
  });

  const vendedor = await vendedorService.findLinkedActive(ADMIN);

  assert.deepEqual(vendedor, { _id: SELLER_ID, nombre: 'Juani' });
  assert.deepEqual(filters, [[{ usuario: ADMIN, activo: true }, 'nombre']]);
});

test('the admin seller list includes who each seller is linked to', async () => {
  const projections = [];
  stub(Vendedor, 'find', (filter, projection) => {
    projections.push(projection);
    return { sort: () => lean([]) };
  });

  await vendedorService.listForAdmin();

  assert.ok(projections[0].split(' ').includes('usuario'));
  assert.ok(!projections[0].split(' ').includes('pinHash'));
});
