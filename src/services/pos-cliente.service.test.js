const { test, afterEach } = require('node:test');
const assert = require('node:assert/strict');
require('../test-helpers/test-env');

const User = require('../models/User');
const userService = require('./user.service');
const passwordResetService = require('./password-reset.service');
const clienteService = require('./pos-cliente.service');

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

const CLIENT_ID = '64b7f0c2a1b2c3d4e5f60b01';
const ANA = { _id: CLIENT_ID, name: 'Ana', phone: '+5491145678901', role: 'mayorista' };

/** A chainable find().select().sort().limit().lean() that records its calls */
const query = (result, calls) => {
  const chain = {
    select: (fields) => (calls.select = fields, chain),
    sort: (sort) => (calls.sort = sort, chain),
    limit: (n) => (calls.limit = n, chain),
    lean: async () => result,
  };
  return chain;
};

// ---------- search ----------

test('search looks up active clients by name, email or phone and returns only name, phone and role', async () => {
  const calls = {};
  stub(User, 'find', (filter) => {
    calls.filter = filter;
    return query([ANA], calls);
  });

  const result = await clienteService.search(' Ana ');

  assert.deepEqual(result, [ANA]);
  assert.deepEqual(calls.filter.role, { $in: ['minorista', 'mayorista'] });
  assert.deepEqual(calls.filter.isActive, { $ne: false });
  const fields = calls.filter.$or.map((condition) => Object.keys(condition)[0]);
  assert.deepEqual(fields.sort(), ['email', 'name']);
  // The delivery address (when the client has one) prefills "para enviar"
  assert.equal(calls.select, 'name phone role direccion');
  assert.equal(calls.limit, 10);
});

test('search returns the delivery address of a client that has one, and none for the rest', async () => {
  const direccion = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' };
  stub(User, 'find', () => query([{ ...ANA, direccion }, ANA], {}));

  const result = await clienteService.search('Ana');

  assert.deepEqual(result, [{ ...ANA, direccion }, ANA]);
  assert.equal('direccion' in result[1], false);
});

test('search also matches the digits of a phone, whatever way it is typed', async () => {
  const calls = {};
  stub(User, 'find', (filter) => {
    calls.filter = filter;
    return query([], calls);
  });

  await clienteService.search('11 4567-89');

  const phone = calls.filter.$or.find((condition) => condition.phone).phone;
  assert.equal(phone.$regex, '11456789');
});

test('search escapes regex characters typed by the seller', async () => {
  const calls = {};
  stub(User, 'find', (filter) => {
    calls.filter = filter;
    return query([], calls);
  });

  await clienteService.search('a.b*');

  assert.equal(calls.filter.$or[0].name?.$regex ?? calls.filter.$or[1].name.$regex, 'a\\.b\\*');
});

test('search needs at least 2 characters and does not query for less', async () => {
  stub(User, 'find', () => assert.fail('should not query'));

  assert.deepEqual(await clienteService.search(' a '), []);
  assert.deepEqual(await clienteService.search(undefined), []);
});

// ---------- create ----------

const stubCreate = ({ existing = null, mailError } = {}) => {
  const calls = { created: [], invites: [] };
  stub(User, 'findOne', (filter) => {
    calls.findOne = filter;
    return { select: () => ({ lean: async () => existing }) };
  });
  stub(userService, 'createByAdmin', async (data) => {
    calls.created.push(data);
    return { _id: 'new-id', name: data.name, phone: data.phone, role: data.role, email: data.email };
  });
  stub(passwordResetService, 'sendInviteMail', async (user, options) => {
    calls.invites.push([user, options]);
    if (mailError) throw mailError;
  });
  return calls;
};

test('create registers a minorista web account and mails a 7-day invite', async () => {
  const calls = stubCreate();

  const result = await clienteService.create({ name: 'Caro', phone: '+5491145678901', email: 'caro@mail.com' });

  assert.deepEqual(calls.created, [{ name: 'Caro', phone: '+5491145678901', email: 'caro@mail.com', role: 'minorista' }]);
  assert.deepEqual(calls.invites[0][1], { days: 7 });
  assert.deepEqual(result, {
    cliente: { _id: 'new-id', name: 'Caro', phone: '+5491145678901', role: 'minorista' },
    inviteSent: true,
  });
});

test('create never takes a role from the caller: a store cannot create a mayorista', async () => {
  const calls = stubCreate();

  await clienteService.create({ name: 'Caro', phone: '+5491145678901', email: 'caro@mail.com', role: 'mayorista' });

  assert.equal(calls.created[0].role, 'minorista');
});

test('create keeps the client when the invite mail fails', async () => {
  const calls = stubCreate({ mailError: new Error('smtp down') });

  const result = await clienteService.create({ name: 'Caro', phone: '+5491145678901', email: 'caro@mail.com' });

  assert.equal(calls.created.length, 1);
  assert.equal(result.inviteSent, false);
});

test('create with the email of an existing client answers 409 CLIENT_EXISTS with that client', async () => {
  const calls = stubCreate({ existing: { ...ANA, email: 'ana@mail.com', isActive: true } });

  await assert.rejects(clienteService.create({ name: 'Otra', phone: '+5491100000000', email: 'ANA@mail.com ' }), (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, 'CLIENT_EXISTS');
    assert.deepEqual(err.details, { cliente: ANA });
    return true;
  });
  assert.deepEqual(calls.findOne, { email: 'ana@mail.com' });
  assert.equal(calls.created.length, 0);
});

test('create with the email of a non-client account (admin, store, inactive) answers 409 EMAIL_IN_USE without its data', async () => {
  for (const existing of [
    { _id: 'x', name: 'Admin', role: 'admin' },
    { _id: 'y', name: 'Local', role: 'sucursal' },
    { _id: 'z', name: 'Baja', role: 'minorista', isActive: false },
  ]) {
    const calls = stubCreate({ existing });
    await assert.rejects(clienteService.create({ name: 'Caro', phone: '+5491145678901', email: 'x@mail.com' }), (err) => {
      assert.equal(err.statusCode, 409);
      assert.equal(err.code, 'EMAIL_IN_USE');
      assert.equal(err.details, undefined);
      return true;
    });
    assert.equal(calls.created.length, 0);
    while (restorers.length) restorers.pop()();
  }
});

// ---------- findForSale ----------

test('findForSale returns an active client with its name and role', async () => {
  const filters = [];
  stub(User, 'findOne', (filter) => {
    filters.push(filter);
    return { select: () => ({ lean: async () => ANA }) };
  });

  assert.deepEqual(await clienteService.findForSale(CLIENT_ID), ANA);
  assert.deepEqual(filters, [{ _id: CLIENT_ID, role: { $in: ['minorista', 'mayorista'] }, isActive: { $ne: false } }]);
});

test('findForSale refuses an unknown, inactive or non-client account with 400 CLIENT_NOT_FOUND', async () => {
  stub(User, 'findOne', () => ({ select: () => ({ lean: async () => null }) }));

  await assert.rejects(clienteService.findForSale(CLIENT_ID), { statusCode: 400, code: 'CLIENT_NOT_FOUND' });
});
