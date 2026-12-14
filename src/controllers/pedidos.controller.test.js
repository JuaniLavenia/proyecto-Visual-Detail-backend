const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const pedidoService = require('../services/pedido.service');
const { AppError } = require('../middleware/error.middleware');
const { createPedido } = require('./pedidos.controller');

const original = { createForUser: pedidoService.createForUser };

let calls;

const mockRes = () => {
  const res = { statusCode: 200, body: null };
  res.status = (code) => {
    res.statusCode = code;
    return res;
  };
  res.json = (body) => {
    res.body = body;
    return res;
  };
  return res;
};

// asyncHandler does not return the inner promise: wait for res.json or next
const invoke = (handler, req) =>
  new Promise((resolve) => {
    const res = mockRes();
    const json = res.json;
    res.json = (body) => {
      json(body);
      resolve({ res });
      return res;
    };
    handler(req, res, (err) => resolve({ res, err }));
  });

beforeEach(() => {
  calls = [];
  pedidoService.createForUser = async (user, data) => {
    calls.push({ user, data });
    return { numeroPedido: 7, telefono: data.telefono ?? user.phone };
  };
});

afterEach(() => {
  pedidoService.createForUser = original.createForUser;
});

test('createPedido uses the token user and ignores usuario and total from the body', async () => {
  const user = { _id: 'token-user', phone: '1145678901' };
  const productos = [{ productId: '64b7f0c2a1b2c3d4e5f60720', cantidad: 1 }];
  const req = {
    user,
    userId: user._id,
    body: { usuario: 'someone-else', total: 0, productos, telefono: '+541123456789' },
  };

  const { res, err } = await invoke(createPedido, req);

  assert.equal(err, undefined);
  assert.equal(res.statusCode, 201);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].user, user);
  assert.deepEqual(calls[0].data, { productos, telefono: '+541123456789' });
  assert.equal(res.body.success, true);
});

test('createPedido forwards the delivery type and address, and ignores a shipping cost sent by the client', async () => {
  const user = { _id: 'token-user', phone: '1145678901' };
  const productos = [{ productId: '64b7f0c2a1b2c3d4e5f60720', cantidad: 1 }];
  const direccion = { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' };
  const req = {
    user,
    userId: user._id,
    body: { productos, tipoEntrega: 'envio', direccion, costoEnvio: 1, direccionEnvio: { calle: 'x', ciudad: 'y' } },
  };

  const { err } = await invoke(createPedido, req);

  assert.equal(err, undefined);
  assert.deepEqual(calls[0].data, { productos, telefono: undefined, tipoEntrega: 'envio', direccion });
});

test('createPedido treats a null delivery type as not given', async () => {
  const user = { _id: 'token-user' };
  const productos = [{ productId: '64b7f0c2a1b2c3d4e5f60720', cantidad: 1 }];

  await invoke(createPedido, { user, userId: user._id, body: { productos, tipoEntrega: null, direccion: null } });

  assert.deepEqual(calls[0].data, { productos, telefono: undefined });
});

// ---------- modificarEstadoPedido ----------

const { modificarEstadoPedido } = require('./pedidos.controller');

const OWNER_ID = '64b7f0c2a1b2c3d4e5f60711';
const ORDER_ID = '64b7f0c2a1b2c3d4e5f60799';

const stubOrder = (estado) => {
  const updates = [];
  pedidoService.findById = async (id) => (id === ORDER_ID ? { _id: ORDER_ID, usuario: OWNER_ID, estado } : null);
  pedidoService.changeStatus = async (id, estado, options = {}) => {
    updates.push({ id, data: { estado }, onlyIfPending: Boolean(options.onlyIfPending) });
    return { _id: id, estado };
  };
  return updates;
};

const statusRequest = ({ role = 'minorista', userId = OWNER_ID, nuevoEstado }) => ({
  userId,
  userRole: role,
  params: { id: ORDER_ID },
  body: { nuevoEstado },
});

const originalStatusFns = { findById: pedidoService.findById, changeStatus: pedidoService.changeStatus };

afterEach(() => {
  pedidoService.findById = originalStatusFns.findById;
  pedidoService.changeStatus = originalStatusFns.changeStatus;
});

test('modificarEstadoPedido forbids the owner from completing their own order', async () => {
  const updates = stubOrder('Pendiente');

  const { err } = await invoke(modificarEstadoPedido, statusRequest({ nuevoEstado: 'Completado' }));

  assert.equal(err.statusCode, 403);
  assert.equal(err.code, 'FORBIDDEN');
  assert.deepEqual(updates, []);
});

test('modificarEstadoPedido forbids the owner from reopening a cancelled order', async () => {
  const updates = stubOrder('Cancelado');

  const { err } = await invoke(modificarEstadoPedido, statusRequest({ nuevoEstado: 'Pendiente' }));

  assert.equal(err.statusCode, 403);
  assert.equal(err.code, 'FORBIDDEN');
  assert.deepEqual(updates, []);
});

test('modificarEstadoPedido lets the owner cancel a pending order', async () => {
  const updates = stubOrder('Pendiente');

  const { res, err } = await invoke(modificarEstadoPedido, statusRequest({ nuevoEstado: 'Cancelado' }));

  assert.equal(err, undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(updates, [{ id: ORDER_ID, data: { estado: 'Cancelado' }, onlyIfPending: true }]);
});

test('modificarEstadoPedido refuses an owner cancel of a non-pending order with 400 INVALID_STATE', async () => {
  const updates = stubOrder('Completado');

  const { res, err } = await invoke(modificarEstadoPedido, statusRequest({ nuevoEstado: 'Cancelado' }));

  assert.ok(err instanceof AppError);
  assert.equal(err.statusCode, 400);
  assert.equal(err.code, 'INVALID_STATE');
  assert.equal(err.message, 'No se puede cancelar un pedido que no está pendiente');
  assert.equal(res.body, null);
  assert.deepEqual(updates, []);
});

// ---------- cancelPedido ----------

const { cancelPedido } = require('./pedidos.controller');

test('cancelPedido refuses a non-pending order with 400 INVALID_STATE', async () => {
  const updates = stubOrder('Completado');

  const { res, err } = await invoke(cancelPedido, statusRequest({}));

  assert.ok(err instanceof AppError);
  assert.equal(err.statusCode, 400);
  assert.equal(err.code, 'INVALID_STATE');
  assert.equal(err.message, 'No se puede cancelar un pedido que no está pendiente');
  assert.equal(res.body, null);
  assert.deepEqual(updates, []);
});

test('cancelPedido cancels a pending order of its owner', async () => {
  const updates = stubOrder('Pendiente');

  const { res, err } = await invoke(cancelPedido, statusRequest({}));

  assert.equal(err, undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(updates, [{ id: ORDER_ID, data: { estado: 'Cancelado' }, onlyIfPending: true }]);
});

test('modificarEstadoPedido forbids a user who does not own the order', async () => {
  const updates = stubOrder('Pendiente');

  const { err } = await invoke(
    modificarEstadoPedido,
    statusRequest({ userId: '64b7f0c2a1b2c3d4e5f60712', nuevoEstado: 'Cancelado' })
  );

  assert.equal(err.statusCode, 403);
  assert.deepEqual(updates, []);
});

test('modificarEstadoPedido keeps full status control for admins', async () => {
  const updates = stubOrder('Cancelado');

  const { res, err } = await invoke(
    modificarEstadoPedido,
    statusRequest({ role: 'admin', userId: '64b7f0c2a1b2c3d4e5f60701', nuevoEstado: 'Completado' })
  );

  assert.equal(err, undefined);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(updates, [{ id: ORDER_ID, data: { estado: 'Completado' }, onlyIfPending: false }]);
});
