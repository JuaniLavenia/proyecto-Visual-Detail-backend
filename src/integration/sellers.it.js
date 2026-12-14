const { test, before, after, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

// Loads .env, refuses any database not ending in -it/-test, drops it
const { connect, disconnect, createCollections } = require('./harness');
const User = require('../models/User');
const Sucursal = require('../models/Sucursal');
const Vendedor = require('../models/Vendedor');
const vendedorService = require('../services/vendedor.service');
const userService = require('../services/user.service');
const { getMainStore } = require('../services/inventory.service');

let store;

before(async () => {
  await connect();
  await createCollections([User, Sucursal, Vendedor]);
});
after(disconnect);

beforeEach(async () => {
  await Vendedor.deleteMany({});
  store = await getMainStore();
});

const newSeller = (pin = '1234') => vendedorService.create({ nombre: 'Carlos', pin });

test('a seller is created with a hashed PIN that is never returned', async () => {
  const created = await newSeller('0042');

  assert.equal(created.pinHash, undefined);
  assert.deepEqual(created.sucursales.map(String), [String(store._id)]);
  const stored = await Vendedor.findById(created._id).select('+pinHash').lean();
  assert.notEqual(stored.pinHash, '0042');
  const listed = await vendedorService.listForAdmin();
  assert.equal(listed[0].pinHash, undefined);
});

test('a burst of parallel wrong PINs checks at most 5 and locks the seller', async () => {
  const { _id } = await newSeller();

  const results = await Promise.allSettled(
    Array.from({ length: 15 }, () =>
      vendedorService.selectSeller({ sucursalId: store._id, userId: 'u1', vendedorId: _id, pin: '9999' })
    )
  );

  const codes = results.map((r) => r.reason?.code);
  assert.ok(codes.every((code) => code === 'INVALID_PIN' || code === 'PIN_LOCKED'), JSON.stringify(codes));
  assert.ok(codes.filter((code) => code === 'INVALID_PIN').length <= 4, JSON.stringify(codes));
  const stored = await Vendedor.findById(_id).lean();
  assert.ok(stored.bloqueadoHasta > new Date(), 'locked');

  // Locked: even the right PIN is refused until the admin sets a new one
  await assert.rejects(
    vendedorService.selectSeller({ sucursalId: store._id, userId: 'u1', vendedorId: _id, pin: '1234' }),
    { code: 'PIN_LOCKED' }
  );
  await vendedorService.update(_id, { pin: '5678' });
  const session = await vendedorService.selectSeller({ sucursalId: store._id, userId: 'u1', vendedorId: _id, pin: '5678' });
  assert.equal(session.vendedor.nombre, 'Carlos');
});

test('a deactivated seller disappears from the picker and cannot be selected', async () => {
  const { _id } = await newSeller();
  await vendedorService.update(_id, { activo: false });

  assert.deepEqual(await vendedorService.listForStore(store._id), []);
  await assert.rejects(
    vendedorService.selectSeller({ sucursalId: store._id, userId: 'u1', vendedorId: _id, pin: '1234' }),
    { code: 'VENDEDOR_NOT_FOUND' }
  );
});

test('a store account is bound to the main store, and unbound when it becomes a customer', async () => {
  await User.deleteMany({});
  const account = await userService.createByAdmin({ email: 'local@mail.com', role: 'sucursal' });
  assert.equal(String((await User.findById(account._id).lean()).sucursal), String(store._id));

  await userService.updateByAdmin(account._id, null, { role: 'minorista' });
  const after = await User.findById(account._id).lean();
  assert.equal(after.role, 'minorista');
  assert.equal(after.sucursal, undefined);

  // The model itself refuses a store account without a store
  await assert.rejects(User.create({ email: 'x@mail.com', password: 'secret123', role: 'sucursal' }), /sucursal/);
});

test('a seller stored without the attempts counter can still enter its PIN', async () => {
  const bcrypt = require('bcryptjs');
  // Inserted outside Mongoose, so no defaults (no intentosFallidos, no bloqueadoHasta)
  const { insertedId } = await Vendedor.collection.insertOne({
    nombre: 'Legado',
    pinHash: await bcrypt.hash('1234', 4),
    sucursales: [store._id],
    activo: true,
  });

  const session = await vendedorService.selectSeller({ sucursalId: store._id, userId: 'u1', vendedorId: insertedId, pin: '1234' });

  assert.equal(session.vendedor.nombre, 'Legado');
});

// ---------- "Soy yo" (U7b) ----------

const { Types } = require('mongoose');

test('an admin is linked to one seller at most: linking another one moves the link, and a seller from before the field links fine', async () => {
  const admin = new Types.ObjectId();
  const first = await newSeller();
  const second = await vendedorService.create({ nombre: 'Juani', pin: '5678' });
  // A seller stored before the field existed has no "usuario" at all
  await Vendedor.collection.updateOne({ _id: second._id }, { $unset: { usuario: '' } });

  await vendedorService.linkToUser(first._id, admin);
  const moved = await vendedorService.linkToUser(second._id, admin);

  assert.equal(String(moved.usuario), String(admin));
  const linked = await Vendedor.find({ usuario: admin }).lean();
  assert.deepEqual(linked.map((s) => String(s._id)), [String(second._id)]);
  assert.equal(String((await vendedorService.findLinkedActive(admin))._id), String(second._id));
});

test('the database itself refuses two sellers linked to the same user', async () => {
  const admin = new Types.ObjectId();
  const a = await newSeller();
  const b = await vendedorService.create({ nombre: 'Ana', pin: '5678' });
  await Vendedor.updateOne({ _id: a._id }, { usuario: admin });

  await assert.rejects(Vendedor.updateOne({ _id: b._id }, { usuario: admin }), { code: 11000 });
});

test('a seller linked to another admin cannot be taken, and a deactivated linked seller no longer acts for the admin', async () => {
  const owner = new Types.ObjectId();
  const intruder = new Types.ObjectId();
  const seller = await newSeller();
  await vendedorService.linkToUser(seller._id, owner);

  await assert.rejects(vendedorService.linkToUser(seller._id, intruder), { statusCode: 409, code: 'SELLER_ALREADY_LINKED' });
  await assert.rejects(vendedorService.unlinkFromUser(seller._id, intruder), { statusCode: 404, code: 'SELLER_NOT_LINKED' });

  await vendedorService.update(seller._id, { activo: false });
  assert.equal(await vendedorService.findLinkedActive(owner), null);
});
