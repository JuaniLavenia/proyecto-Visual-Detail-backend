const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

// Must load first: pins the test environment and blocks DB connections
const {
  app,
  ADMIN_ID,
  USER_ID,
  accessTokenFor,
  bearer,
  stub,
  spy,
  restoreStubs,
  fakeUser,
  stubUsers,
} = require('../test-helpers/http-app');
const request = require('supertest');
const jwt = require('jsonwebtoken');
const { AppError: DeliveryError } = require('../middleware/error.middleware');

const config = require('../config');
const Sucursal = require('../models/Sucursal');
const productService = require('../services/product.service');
const vendedorService = require('../services/vendedor.service');

const STORE_USER_ID = '64b7f0c2a1b2c3d4e5f60704';
const OTHER_STORE_USER_ID = '64b7f0c2a1b2c3d4e5f60705';
const SUCURSAL_ID = '64b7f0c2a1b2c3d4e5f60801';
const VENDEDOR_ID = '64b7f0c2a1b2c3d4e5f60901';
const SUCURSAL = { _id: SUCURSAL_ID, nombre: 'Local principal', principal: true, activa: true };

let sucursales;

beforeEach(() => {
  stubUsers(
    fakeUser(ADMIN_ID, { role: 'admin' }),
    fakeUser(USER_ID),
    fakeUser(STORE_USER_ID, { role: 'sucursal', sucursal: SUCURSAL_ID }),
    fakeUser(OTHER_STORE_USER_ID, { role: 'sucursal', sucursal: SUCURSAL_ID })
  );
  sucursales = new Map([[SUCURSAL_ID, SUCURSAL]]);
  stub(Sucursal, 'findById', (id) => ({ lean: async () => sucursales.get(String(id)) || null }));
});

afterEach(restoreStubs);

const send = (method, path, { token, body, headers = {} } = {}) => {
  let req = request(app)[method](path).set(headers);
  if (token) req = req.set(bearer(token));
  return body ? req.send(body) : req;
};

const storeToken = () => accessTokenFor(STORE_USER_ID);

const sellerToken = (payload = {}, expiresIn = '12h') =>
  jwt.sign(
    { type: 'seller', uid: STORE_USER_ID, sid: SUCURSAL_ID, vid: VENDEDOR_ID, ...payload },
    config.get('jwt.secret'),
    { expiresIn }
  );

// ---------- the store account only reaches the sales mode ----------

const SHOP_ROUTES = [
  { name: 'cart', method: 'get', path: `/api/cart/${STORE_USER_ID}` },
  { name: 'order create', method: 'post', path: '/api/pedidos', body: {} },
  { name: 'admin users list', method: 'get', path: '/api/users' },
  { name: 'own profile', method: 'get', path: `/api/user/${STORE_USER_ID}` },
];

for (const route of SHOP_ROUTES) {
  test(`a store account is refused on ${route.method.toUpperCase()} ${route.path} (${route.name})`, async () => {
    const res = await send(route.method, route.path, { token: storeToken(), body: route.body });

    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'STORE_ACCOUNT_RESTRICTED');
    assert.equal(res.body.error.message, 'Esta cuenta solo puede usar el modo venta');
  });
}

test('a store account can still browse the public catalog (retail view)', async () => {
  const findAll = stub(productService, 'findAll', spy({ products: [{ _id: 'p1', name: 'Cera', price: 10, precioMayorista: 7 }], currentPage: 1, totalPages: 1, totalProducts: 1 }));

  const res = await send('get', '/api/productos', { token: storeToken() });

  assert.equal(res.status, 200);
  assert.equal(findAll.calls.length, 1);
  assert.equal(res.body.data[0].precioMayorista, undefined);
});

// ---------- sales-mode routes only accept a store account ----------

const POS_ROUTES = [
  { method: 'get', path: '/api/pos/vendedores' },
  { method: 'post', path: '/api/pos/vendedor-activo', body: { vendedorId: VENDEDOR_ID, pin: '1234' } },
  { method: 'get', path: '/api/pos/sesion' },
];

for (const route of POS_ROUTES) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  test(`${label} rejects a request without token with 401`, async () => {
    const res = await send(route.method, route.path, { body: route.body });
    assert.equal(res.status, 401);
  });

  for (const [who, uid] of [['customer', USER_ID], ['admin', ADMIN_ID]]) {
    test(`${label} refuses a ${who} with 403 STORE_ACCOUNT_REQUIRED`, async () => {
      const res = await send(route.method, route.path, { token: accessTokenFor(uid), body: route.body });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
    });
  }
}

test('a store account whose store was deactivated is refused with 403 STORE_INACTIVE', async () => {
  sucursales.set(SUCURSAL_ID, { ...SUCURSAL, activa: false });

  const res = await send('get', '/api/pos/vendedores', { token: storeToken() });

  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'STORE_INACTIVE');
});

test('GET /api/pos/vendedores lists the active sellers of the account store', async () => {
  const list = stub(vendedorService, 'listForStore', spy([{ _id: VENDEDOR_ID, nombre: 'Carlos' }]));

  const res = await send('get', '/api/pos/vendedores', { token: storeToken() });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ _id: VENDEDOR_ID, nombre: 'Carlos' }]);
  assert.equal(String(list.calls[0][0]), SUCURSAL_ID);
});

test('POST /api/pos/vendedor-activo validates the seller id and a 4-6 digit PIN', async () => {
  const select = stub(vendedorService, 'selectSeller', spy({}));

  for (const body of [{ pin: '1234' }, { vendedorId: 'x', pin: '1234' }, { vendedorId: VENDEDOR_ID, pin: '12a4' }, { vendedorId: VENDEDOR_ID, pin: '123' }, { vendedorId: VENDEDOR_ID, pin: 1234 }]) {
    const res = await send('post', '/api/pos/vendedor-activo', { token: storeToken(), body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(select.calls.length, 0);
});

test('POST /api/pos/vendedor-activo passes the store, account and PIN to the service', async () => {
  const session = { token: 'seller-token', vendedor: { _id: VENDEDOR_ID, nombre: 'Carlos' } };
  const select = stub(vendedorService, 'selectSeller', spy(session));

  const res = await send('post', '/api/pos/vendedor-activo', {
    token: storeToken(),
    body: { vendedorId: VENDEDOR_ID, pin: '1234' },
  });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, session);
  const [args] = select.calls[0];
  assert.equal(String(args.sucursalId), SUCURSAL_ID);
  assert.equal(String(args.userId), STORE_USER_ID);
  assert.equal(args.vendedorId, VENDEDOR_ID);
  assert.equal(args.pin, '1234');
});

// ---------- active seller (X-Seller-Token) ----------

const stubActiveSeller = (vendedor = { _id: VENDEDOR_ID, nombre: 'Carlos', activo: true, sucursales: [SUCURSAL_ID] }) =>
  stub(vendedorService, 'findActiveForStore', spy(vendedor));

test('GET /api/pos/sesion returns the store and the active seller', async () => {
  stubActiveSeller();

  const res = await send('get', '/api/pos/sesion', { token: storeToken(), headers: { 'X-Seller-Token': sellerToken() } });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, {
    sucursal: { _id: SUCURSAL_ID, nombre: 'Local principal' },
    vendedor: { _id: VENDEDOR_ID, nombre: 'Carlos' },
  });
});

test('GET /api/pos/sesion without a seller answers 403 SELLER_REQUIRED (never 401, which would log the store out)', async () => {
  const res = await send('get', '/api/pos/sesion', { token: storeToken() });

  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'SELLER_REQUIRED');
});

for (const [name, token] of [
  ['garbage', () => 'not-a-token'],
  ['expired', () => sellerToken({}, '-1s')],
  ['an access token', () => accessTokenFor(STORE_USER_ID)],
  ['issued to another store account', () => sellerToken({ uid: OTHER_STORE_USER_ID })],
  ['issued for another store', () => sellerToken({ sid: '64b7f0c2a1b2c3d4e5f60899' })],
]) {
  test(`GET /api/pos/sesion refuses a seller token that is ${name} with 403 SELLER_REQUIRED`, async () => {
    const findSeller = stubActiveSeller();

    const res = await send('get', '/api/pos/sesion', { token: storeToken(), headers: { 'X-Seller-Token': token() } });

    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SELLER_REQUIRED');
    assert.equal(findSeller.calls.length, 0);
  });
}

test('GET /api/pos/sesion refuses a seller deactivated after selecting', async () => {
  stubActiveSeller(null);

  const res = await send('get', '/api/pos/sesion', { token: storeToken(), headers: { 'X-Seller-Token': sellerToken() } });

  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'SELLER_REQUIRED');
});

// ---------- admin: sellers and stores ----------

const ADMIN_SELLER_ROUTES = [
  { method: 'get', path: '/api/vendedores' },
  { method: 'post', path: '/api/vendedores', body: { nombre: 'Carlos', pin: '1234' } },
  { method: 'patch', path: `/api/vendedores/${VENDEDOR_ID}`, body: { activo: false } },
  { method: 'get', path: '/api/sucursales' },
  { method: 'get', path: '/api/ventas/resumen' },
  { method: 'put', path: `/api/vendedores/${VENDEDOR_ID}/soy-yo` },
  { method: 'delete', path: `/api/vendedores/${VENDEDOR_ID}/soy-yo` },
];

for (const route of ADMIN_SELLER_ROUTES) {
  const label = `${route.method.toUpperCase()} ${route.path}`;
  for (const [who, uid, code] of [
    ['customer', USER_ID, 'ADMIN_REQUIRED'],
    ['store account', STORE_USER_ID, 'STORE_ACCOUNT_RESTRICTED'],
  ]) {
    test(`${label} refuses a ${who} with 403 ${code}`, async () => {
      const res = await send(route.method, route.path, { token: accessTokenFor(uid), body: route.body });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, code);
    });
  }
}

test('POST /api/vendedores validates name, PIN and stores', async () => {
  const create = stub(vendedorService, 'create', spy({}));

  for (const body of [
    { pin: '1234' },
    { nombre: '   ', pin: '1234' },
    { nombre: 'Carlos' },
    { nombre: 'Carlos', pin: '12' },
    { nombre: 'Carlos', pin: '1234567' },
    { nombre: 'Carlos', pin: '1234', sucursales: ['x'] },
    { nombre: 'Carlos', pin: '1234', sucursales: [] },
  ]) {
    const res = await send('post', '/api/vendedores', { token: accessTokenFor(ADMIN_ID), body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(create.calls.length, 0);
});

test('POST /api/vendedores creates a seller and answers 201', async () => {
  const created = { _id: VENDEDOR_ID, nombre: 'Carlos', activo: true, sucursales: [SUCURSAL_ID] };
  const create = stub(vendedorService, 'create', spy(created));

  const res = await send('post', '/api/vendedores', {
    token: accessTokenFor(ADMIN_ID),
    body: { nombre: ' Carlos ', pin: '1234', sucursales: [SUCURSAL_ID] },
  });

  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data, created);
  assert.deepEqual(create.calls[0][0], { nombre: 'Carlos', pin: '1234', sucursales: [SUCURSAL_ID] });
});

test('PATCH /api/vendedores/:id only accepts nombre, pin, sucursales and activo', async () => {
  const update = stub(vendedorService, 'update', spy({}));

  for (const body of [{}, { pinHash: 'x' }, { activo: 'false' }, { pin: '12' }]) {
    const res = await send('patch', `/api/vendedores/${VENDEDOR_ID}`, { token: accessTokenFor(ADMIN_ID), body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(update.calls.length, 0);

  const res = await send('patch', `/api/vendedores/${VENDEDOR_ID}`, {
    token: accessTokenFor(ADMIN_ID),
    body: { activo: false, pin: '987654' },
  });
  assert.equal(res.status, 200);
  assert.deepEqual(update.calls[0], [VENDEDOR_ID, { activo: false, pin: '987654' }]);
});

test('GET /api/sucursales lists the stores for an admin', async () => {
  stub(vendedorService, 'listStores', spy([SUCURSAL]));

  const res = await send('get', '/api/sucursales', { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [SUCURSAL]);
});

// ---------- admin: daily sales summary ----------

const resumenVentasService = require('../services/resumen-ventas.service');

test('GET /api/ventas/resumen forwards the store and the date and returns the summary', async () => {
  const resumen = { sucursal: { _id: SUCURSAL_ID, nombre: 'Local principal' }, fecha: '2026-12-14', total: 0 };
  const daily = stub(resumenVentasService, 'daily', spy(resumen));

  const res = await send('get', `/api/ventas/resumen?sucursal=${SUCURSAL_ID}&fecha=2026-12-14`, { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, resumen);
  assert.deepEqual(daily.calls[0][0], { sucursalId: SUCURSAL_ID, fecha: '2026-12-14' });
});

test('GET /api/ventas/resumen without filters leaves the defaults to the service', async () => {
  const daily = stub(resumenVentasService, 'daily', spy({}));

  const res = await send('get', '/api/ventas/resumen', { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 200);
  assert.deepEqual(daily.calls[0][0], { sucursalId: undefined, fecha: undefined });
});

test('GET /api/ventas/resumen refuses a malformed store or date with 400', async () => {
  const daily = stub(resumenVentasService, 'daily', spy({}));

  for (const qs of [
    'sucursal=abc',
    'fecha=14/12/2026',
    'fecha=2026-13-01',
    'fecha=2026-02-30',
    'fecha=2026-12-14T00:00',
    'fecha=2026-12-14&fecha=2026-12-15',
    `sucursal=${SUCURSAL_ID}&sucursal=${SUCURSAL_ID}`,
  ]) {
    const res = await send('get', `/api/ventas/resumen?${qs}`, { token: accessTokenFor(ADMIN_ID) });
    assert.equal(res.status, 400, qs);
  }
  assert.equal(daily.calls.length, 0);
});

test('GET /api/ventas/resumen passes a 404 for an unknown store through', async () => {
  stub(resumenVentasService, 'daily', async () => {
    throw new DeliveryError('Sucursal no encontrada', 404, 'STORE_NOT_FOUND');
  });

  const res = await send('get', `/api/ventas/resumen?sucursal=${SUCURSAL_ID}`, { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 404);
  assert.equal(res.body.error.code, 'STORE_NOT_FOUND');
});

// ---------- admin: store accounts are regular users with role "sucursal" ----------

const userService = require('../services/user.service');

test('PATCH /api/users/:id accepts role sucursal with a store, and refuses a malformed store id', async () => {
  const update = stub(userService, 'updateByAdmin', spy({ _id: USER_ID }));

  const bad = await send('patch', `/api/users/${USER_ID}`, { token: accessTokenFor(ADMIN_ID), body: { role: 'sucursal', sucursal: 'x' } });
  assert.equal(bad.status, 400);
  assert.equal(update.calls.length, 0);

  const ok = await send('patch', `/api/users/${USER_ID}`, {
    token: accessTokenFor(ADMIN_ID),
    body: { role: 'sucursal', sucursal: SUCURSAL_ID },
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(update.calls[0][2], { role: 'sucursal', sucursal: SUCURSAL_ID });
});

test('PUT /api/users/:id/role accepts the sucursal role', async () => {
  const updateRole = stub(userService, 'updateRole', spy({ _id: USER_ID, role: 'sucursal' }));

  const res = await send('put', `/api/users/${USER_ID}/role`, { token: accessTokenFor(ADMIN_ID), body: { role: 'sucursal' } });

  assert.equal(res.status, 200);
  assert.equal(updateRole.calls[0][2], 'sucursal');
});

// ---------- sales (U4) ----------

const ventaService = require('../services/venta.service');

const SALE_ROUTES = [
  { method: 'get', path: '/api/pos/productos' },
  { method: 'post', path: '/api/pos/ventas', body: { lineas: [{ productId: VENDEDOR_ID, cantidad: 1 }], medioPago: 'efectivo' } },
  { method: 'get', path: `/api/pos/ventas/${VENDEDOR_ID}` },
];

for (const route of SALE_ROUTES) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  test(`${label} refuses a customer with 403 STORE_ACCOUNT_REQUIRED`, async () => {
    const res = await send(route.method, route.path, { token: accessTokenFor(USER_ID), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
  });

  test(`${label} needs an active seller (403 SELLER_REQUIRED)`, async () => {
    const res = await send(route.method, route.path, { token: storeToken(), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SELLER_REQUIRED');
  });
}

const asSeller = () => ({ token: storeToken(), headers: { 'X-Seller-Token': sellerToken() } });

test('GET /api/pos/productos returns the catalog with the stock of the account store', async () => {
  stubActiveSeller();
  const list = stub(ventaService, 'listCatalog', spy([{ _id: 'p1', name: 'Cera', price: 1500, stock: 3 }]));

  const res = await send('get', '/api/pos/productos', asSeller());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ _id: 'p1', name: 'Cera', price: 1500, stock: 3 }]);
  assert.equal(String(list.calls[0][0]), SUCURSAL_ID);
});

test('POST /api/pos/ventas validates lines and payment method', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({}));
  const line = { productId: VENDEDOR_ID, cantidad: 1 };

  for (const body of [
    { medioPago: 'efectivo' },
    { lineas: [], medioPago: 'efectivo' },
    { lineas: [{ productId: 'x', cantidad: 1 }], medioPago: 'efectivo' },
    { lineas: [{ ...line, cantidad: 0 }], medioPago: 'efectivo' },
    { lineas: [{ ...line, cantidad: 1.5 }], medioPago: 'efectivo' },
    { lineas: [{ ...line, cantidad: 1000 }], medioPago: 'efectivo' },
    { lineas: [line] },
    { lineas: [line], medioPago: 'cheque' },
    { lineas: Array.from({ length: 101 }, () => line), medioPago: 'efectivo' },
  ]) {
    const res = await send('post', '/api/pos/ventas', { ...asSeller(), body });
    assert.equal(res.status, 400, JSON.stringify(body).slice(0, 120));
  }
  assert.equal(create.calls.length, 0);
});

test('POST /api/pos/ventas records the sale for the session store and seller, never a client price', async () => {
  stubActiveSeller();
  const sale = { _id: 'v1', numeroVenta: 7, total: 1500 };
  const create = stub(ventaService, 'create', spy(sale));

  const res = await send('post', '/api/pos/ventas', {
    ...asSeller(),
    body: { lineas: [{ productId: VENDEDOR_ID, cantidad: 2, precioUnitario: 1 }], medioPago: 'mercadopago' },
  });

  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data, sale);
  const [args] = create.calls[0];
  assert.equal(String(args.sucursal._id), SUCURSAL_ID);
  assert.deepEqual(args.vendedor, { _id: VENDEDOR_ID, nombre: 'Carlos' });
  assert.deepEqual(args.lineas, [{ productId: VENDEDOR_ID, cantidad: 2 }]);
  assert.equal(args.medioPago, 'mercadopago');
});

test('GET /api/pos/ventas/:id returns a sale of the account store', async () => {
  stubActiveSeller();
  const find = stub(ventaService, 'findForStore', spy({ _id: VENDEDOR_ID, numeroVenta: 7 }));

  const res = await send('get', `/api/pos/ventas/${VENDEDOR_ID}`, asSeller());

  assert.equal(res.status, 200);
  assert.equal(res.body.data.numeroVenta, 7);
  assert.equal(find.calls[0][0], VENDEDOR_ID);
  assert.equal(String(find.calls[0][1]), SUCURSAL_ID);
});

// ---------- clients (U5) ----------

const clienteService = require('../services/pos-cliente.service');
const CLIENT_BODY = { name: 'Caro', phone: '11 4567-8901', email: 'caro@mail.com' };

for (const route of [
  { method: 'get', path: '/api/pos/clientes?q=ana' },
  { method: 'post', path: '/api/pos/clientes', body: CLIENT_BODY },
]) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  test(`${label} refuses a customer with 403 STORE_ACCOUNT_REQUIRED`, async () => {
    const res = await send(route.method, route.path, { token: accessTokenFor(USER_ID), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
  });

  test(`${label} needs an active seller (403 SELLER_REQUIRED)`, async () => {
    const res = await send(route.method, route.path, { token: storeToken(), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SELLER_REQUIRED');
  });
}

test('GET /api/pos/clientes searches clients by the q text', async () => {
  stubActiveSeller();
  const found = [{ _id: 'c1', name: 'Ana', phone: '+5491145678901', role: 'mayorista' }];
  const search = stub(clienteService, 'search', spy(found));

  const res = await send('get', '/api/pos/clientes?q=ana', asSeller());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, found);
  assert.deepEqual(search.calls[0], ['ana']);
});

test('POST /api/pos/clientes validates name, phone and email', async () => {
  stubActiveSeller();
  const create = stub(clienteService, 'create', spy({}));

  for (const body of [
    { ...CLIENT_BODY, name: '' },
    { ...CLIENT_BODY, name: 'x'.repeat(81) },
    { ...CLIENT_BODY, phone: undefined },
    { ...CLIENT_BODY, phone: 'abc' },
    { ...CLIENT_BODY, email: 'no-es-mail' },
    { ...CLIENT_BODY, email: undefined },
  ]) {
    const res = await send('post', '/api/pos/clientes', { ...asSeller(), body });
    assert.equal(res.status, 400, JSON.stringify(body));
  }
  assert.equal(create.calls.length, 0);
});

test('POST /api/pos/clientes creates the client with a normalized phone and never forwards a role', async () => {
  stubActiveSeller();
  const result = { cliente: { _id: 'c1', name: 'Caro', phone: '+5491145678901', role: 'minorista' }, inviteSent: true };
  const create = stub(clienteService, 'create', spy(result));

  const res = await send('post', '/api/pos/clientes', { ...asSeller(), body: { ...CLIENT_BODY, role: 'mayorista' } });

  assert.equal(res.status, 201);
  assert.deepEqual(res.body.data, result);
  assert.deepEqual(create.calls[0][0], { name: 'Caro', phone: '+5491145678901', email: 'caro@mail.com' });
});

test('POST /api/pos/clientes answers an existing client as 409 CLIENT_EXISTS with its data', async () => {
  stubActiveSeller();
  const { AppError } = require('../middleware/error.middleware');
  const cliente = { _id: 'c1', name: 'Ana', phone: '+5491145678901', role: 'mayorista' };
  stub(clienteService, 'create', async () => {
    throw new AppError('Ese email ya es de un cliente registrado', 409, 'CLIENT_EXISTS', { cliente });
  });

  const res = await send('post', '/api/pos/clientes', { ...asSeller(), body: CLIENT_BODY });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'CLIENT_EXISTS');
  assert.deepEqual(res.body.error.details, { cliente });
});

test('POST /api/pos/ventas forwards an optional clienteId and refuses an invalid one', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({ _id: 'v1' }));
  const body = { lineas: [{ productId: VENDEDOR_ID, cantidad: 1 }], medioPago: 'efectivo' };

  const bad = await send('post', '/api/pos/ventas', { ...asSeller(), body: { ...body, clienteId: 'x' } });
  assert.equal(bad.status, 400);

  const res = await send('post', '/api/pos/ventas', { ...asSeller(), body: { ...body, clienteId: USER_ID } });
  assert.equal(res.status, 201);
  assert.equal(create.calls[0][0].clienteId, USER_ID);
});

test('POST /api/pos/ventas refuses a clienteId that is not a single id (an array would be cast to $in)', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({}));

  for (const clienteId of [[USER_ID], [USER_ID, ADMIN_ID], { $ne: null }, 12]) {
    const res = await send('post', '/api/pos/ventas', {
      ...asSeller(),
      body: { lineas: [{ productId: VENDEDOR_ID, cantidad: 1 }], medioPago: 'efectivo', clienteId },
    });
    assert.equal(res.status, 400, JSON.stringify(clienteId));
  }
  assert.equal(create.calls.length, 0);
});

// ---------- web orders in the sales mode (U6) ----------

const ORDER_ID = '64b7f0c2a1b2c3d4e5f60c01';

for (const route of [
  { method: 'get', path: '/api/pos/pedidos' },
  { method: 'post', path: `/api/pos/pedidos/${ORDER_ID}/cerrar`, body: { medioPago: 'efectivo' } },
]) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  test(`${label} refuses a customer with 403 STORE_ACCOUNT_REQUIRED`, async () => {
    const res = await send(route.method, route.path, { token: accessTokenFor(USER_ID), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
  });

  test(`${label} refuses an admin with 403 STORE_ACCOUNT_REQUIRED`, async () => {
    const res = await send(route.method, route.path, { token: accessTokenFor(ADMIN_ID), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
  });

  test(`${label} needs an active seller (403 SELLER_REQUIRED)`, async () => {
    const res = await send(route.method, route.path, { token: storeToken(), body: route.body });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SELLER_REQUIRED');
  });
}

test('GET /api/pos/pedidos lists the web orders for the session store', async () => {
  stubActiveSeller();
  const orders = [{ _id: ORDER_ID, numeroPedido: 42, total: 3600 }];
  const list = stub(ventaService, 'listWebOrders', spy(orders));

  const res = await send('get', '/api/pos/pedidos', asSeller());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, orders);
  assert.equal(String(list.calls[0][0]._id), SUCURSAL_ID);
});

test('POST /api/pos/pedidos/:id/cerrar validates the order id and the payment method', async () => {
  stubActiveSeller();
  const closeOrder = stub(ventaService, 'closeWebOrder', spy({}));

  for (const [path, body] of [
    ['/api/pos/pedidos/abc/cerrar', { medioPago: 'efectivo' }],
    [`/api/pos/pedidos/${ORDER_ID}/cerrar`, {}],
    [`/api/pos/pedidos/${ORDER_ID}/cerrar`, { medioPago: 'cheque' }],
    [`/api/pos/pedidos/${ORDER_ID}/cerrar`, { medioPago: ['efectivo'] }],
  ]) {
    const res = await send('post', path, { ...asSeller(), body });
    assert.equal(res.status, 400, `${path} ${JSON.stringify(body)}`);
  }
  assert.equal(closeOrder.calls.length, 0);
});

test('POST /api/pos/pedidos/:id/cerrar closes the order for the session store and seller', async () => {
  stubActiveSeller();
  const sale = { _id: 'v1', numeroVenta: 9, pedidoOrigen: ORDER_ID, total: 3600 };
  const closeOrder = stub(ventaService, 'closeWebOrder', spy(sale));

  const res = await send('post', `/api/pos/pedidos/${ORDER_ID}/cerrar`, {
    ...asSeller(),
    body: { medioPago: 'debito', estado: 'Cancelado', total: 1 },
  });

  assert.equal(res.status, 201);
  assert.equal(res.body.message, 'Pedido cerrado');
  assert.deepEqual(res.body.data, sale);
  const [args] = closeOrder.calls[0];
  assert.deepEqual(Object.keys(args).sort(), ['medioPago', 'pedidoId', 'sucursal', 'vendedor']);
  assert.equal(String(args.sucursal._id), SUCURSAL_ID);
  assert.deepEqual(args.vendedor, { _id: VENDEDOR_ID, nombre: 'Carlos' });
  assert.equal(args.pedidoId, ORDER_ID);
  assert.equal(args.medioPago, 'debito');
});

// ---------- deliveries (U7a) ----------

const DELIVERY_ID = '64b7f0c2a1b2c3d4e5f60e01';
const SALE_BODY = { lineas: [{ productId: VENDEDOR_ID, cantidad: 1 }], medioPago: 'efectivo' };

test('POST /api/pos/ventas without delivery fields forwards none of them (previous behaviour)', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({ _id: 'v1' }));

  const res = await send('post', '/api/pos/ventas', { ...asSeller(), body: SALE_BODY });

  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(create.calls[0][0]).sort(), ['lineas', 'medioPago', 'sucursal', 'vendedor']);
});

test('POST /api/pos/ventas forwards a normalized delivery address and the shipping cost', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({ _id: 'v1' }));

  const res = await send('post', '/api/pos/ventas', {
    ...asSeller(),
    body: {
      ...SALE_BODY,
      entrega: { direccion: { calle: '  Lamadrid  50 ', ciudad: 'Yerba Buena', indicaciones: '', x: 1 }, estado: 'entregado' },
      costoEnvio: 1500,
    },
  });

  assert.equal(res.status, 201);
  const [args] = create.calls[0];
  // Only the address is taken from "entrega": the state is never set by the client
  assert.deepEqual(args.entrega, { direccion: { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' } });
  assert.equal(args.costoEnvio, 1500);
});

test('POST /api/pos/ventas refuses a malformed delivery or shipping cost', async () => {
  stubActiveSeller();
  const create = stub(ventaService, 'create', spy({}));
  const entrega = { direccion: { calle: 'Lamadrid 50', ciudad: 'Yerba Buena' } };

  for (const extra of [
    { entrega: 'Lamadrid 50' },
    { entrega: [] },
    { entrega: {} },
    { entrega: { direccion: {} } },
    { entrega: { direccion: { calle: 'Lamadrid 50' } } },
    { entrega: { direccion: [{ calle: 'a', ciudad: 'b' }] } },
    { entrega, costoEnvio: -1 },
    { entrega, costoEnvio: '1500' },
    { entrega, costoEnvio: [1500] },
    { entrega, costoEnvio: 10000000 },
    { entrega, costoEnvio: null },
  ]) {
    const res = await send('post', '/api/pos/ventas', { ...asSeller(), body: { ...SALE_BODY, ...extra } });
    assert.equal(res.status, 400, JSON.stringify(extra));
  }
  assert.equal(create.calls.length, 0);
});

test('POST /api/pos/pedidos/:id/cerrar forwards an optional shipping cost and refuses a malformed one', async () => {
  stubActiveSeller();
  const closeOrder = stub(ventaService, 'closeWebOrder', spy({ _id: 'v1' }));
  const path = `/api/pos/pedidos/${ORDER_ID}/cerrar`;

  for (const costoEnvio of [-5, '800', [800], null, 10000000]) {
    const res = await send('post', path, { ...asSeller(), body: { medioPago: 'efectivo', costoEnvio } });
    assert.equal(res.status, 400, JSON.stringify(costoEnvio));
  }
  assert.equal(closeOrder.calls.length, 0);

  const res = await send('post', path, { ...asSeller(), body: { medioPago: 'efectivo', costoEnvio: 800, direccion: 'x' } });
  assert.equal(res.status, 201);
  assert.deepEqual(Object.keys(closeOrder.calls[0][0]).sort(), ['costoEnvio', 'medioPago', 'pedidoId', 'sucursal', 'vendedor']);
  assert.equal(closeOrder.calls[0][0].costoEnvio, 800);
});

for (const route of [
  { method: 'get', path: '/api/pos/envios' },
  { method: 'post', path: `/api/pos/envios/${DELIVERY_ID}/entregado` },
]) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  test(`${label} refuses a customer and an admin with 403 STORE_ACCOUNT_REQUIRED`, async () => {
    for (const uid of [USER_ID, ADMIN_ID]) {
      const res = await send(route.method, route.path, { token: accessTokenFor(uid) });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
    }
  });

  test(`${label} needs an active seller (403 SELLER_REQUIRED)`, async () => {
    const res = await send(route.method, route.path, { token: storeToken() });
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'SELLER_REQUIRED');
  });
}

test('GET /api/pos/envios lists the pending deliveries of the session store', async () => {
  stubActiveSeller();
  const deliveries = [{ _id: DELIVERY_ID, numeroVenta: 12 }];
  const list = stub(ventaService, 'listDeliveries', spy(deliveries));

  const res = await send('get', '/api/pos/envios', asSeller());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, deliveries);
  assert.equal(String(list.calls[0][0]._id), SUCURSAL_ID);
});

test('POST /api/pos/envios/:ventaId/entregado validates the id and marks the delivery for the session store and seller', async () => {
  stubActiveSeller();
  const mark = stub(ventaService, 'markDelivered', spy({ _id: DELIVERY_ID, entrega: { estado: 'entregado' } }));

  const bad = await send('post', '/api/pos/envios/abc/entregado', asSeller());
  assert.equal(bad.status, 400);
  assert.equal(mark.calls.length, 0);

  const res = await send('post', `/api/pos/envios/${DELIVERY_ID}/entregado`, { ...asSeller(), body: { estado: 'pendiente', entregadoPor: 'otro' } });

  assert.equal(res.status, 200);
  assert.equal(res.body.message, 'Envío marcado como entregado');
  assert.equal(res.body.data.entrega.estado, 'entregado');
  const [args] = mark.calls[0];
  // Nothing is read from the body: the seller and the store come from the session
  assert.deepEqual(Object.keys(args).sort(), ['sucursal', 'vendedor', 'ventaId']);
  assert.equal(String(args.sucursal._id), SUCURSAL_ID);
  assert.deepEqual(args.vendedor, { _id: VENDEDOR_ID, nombre: 'Carlos' });
  assert.equal(args.ventaId, DELIVERY_ID);
});

test('POST /api/pos/envios/:ventaId/entregado passes the 409 of a delivery already marked through', async () => {
  stubActiveSeller();
  stub(ventaService, 'markDelivered', async () => {
    throw new DeliveryError('Este envío ya se marcó como entregado', 409, 'DELIVERY_ALREADY_DONE');
  });

  const res = await send('post', `/api/pos/envios/${DELIVERY_ID}/entregado`, asSeller());

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'DELIVERY_ALREADY_DONE');
});

// ---------- admin: "Soy yo" and acting as the linked seller (U7b) ----------

test('PUT /api/vendedores/:id/soy-yo links the seller to the admin making the call, never to a user from the body', async () => {
  const link = stub(vendedorService, 'linkToUser', spy({ _id: VENDEDOR_ID, nombre: 'Juani', usuario: ADMIN_ID }));

  const bad = await send('put', '/api/vendedores/abc/soy-yo', { token: accessTokenFor(ADMIN_ID) });
  assert.equal(bad.status, 400);
  assert.equal(link.calls.length, 0);

  const res = await send('put', `/api/vendedores/${VENDEDOR_ID}/soy-yo`, {
    token: accessTokenFor(ADMIN_ID),
    body: { usuario: USER_ID },
  });

  assert.equal(res.status, 200);
  assert.equal(res.body.data.usuario, ADMIN_ID);
  assert.deepEqual(link.calls[0].map(String), [VENDEDOR_ID, ADMIN_ID]);
});

test('PUT /api/vendedores/:id/soy-yo passes a 409 for a seller linked to another user through', async () => {
  stub(vendedorService, 'linkToUser', async () => {
    throw new DeliveryError('Este vendedor ya está vinculado a otro usuario', 409, 'SELLER_ALREADY_LINKED');
  });

  const res = await send('put', `/api/vendedores/${VENDEDOR_ID}/soy-yo`, { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 409);
  assert.equal(res.body.error.code, 'SELLER_ALREADY_LINKED');
});

test('DELETE /api/vendedores/:id/soy-yo unlinks it for the admin making the call', async () => {
  const unlink = stub(vendedorService, 'unlinkFromUser', spy({ _id: VENDEDOR_ID, usuario: null }));

  const res = await send('delete', `/api/vendedores/${VENDEDOR_ID}/soy-yo`, { token: accessTokenFor(ADMIN_ID) });

  assert.equal(res.status, 200);
  assert.deepEqual(unlink.calls[0].map(String), [VENDEDOR_ID, ADMIN_ID]);
});

const MAIN_STORE = { _id: SUCURSAL_ID, nombre: 'Local principal', principal: true, activa: true };
const ADMIN_POS_ROUTES = [
  { method: 'get', path: '/api/pos-admin/pedidos' },
  { method: 'post', path: `/api/pos-admin/pedidos/${ORDER_ID}/cerrar`, body: { medioPago: 'efectivo' } },
  { method: 'get', path: '/api/pos-admin/envios' },
  { method: 'post', path: `/api/pos-admin/envios/${DELIVERY_ID}/entregado` },
];

const stubAdminSeller = (vendedor = { _id: VENDEDOR_ID, nombre: 'Juani' }, store = MAIN_STORE) => {
  const linked = stub(vendedorService, 'findLinkedActive', spy(vendedor));
  const storeFilters = [];
  stub(Sucursal, 'findOne', (filter) => {
    storeFilters.push(filter);
    return { lean: async () => store };
  });
  return { linked, storeFilters };
};

const asAdmin = (extra = {}) => ({ token: accessTokenFor(ADMIN_ID), ...extra });

for (const route of ADMIN_POS_ROUTES) {
  const label = `${route.method.toUpperCase()} ${route.path}`;

  for (const [who, options, code] of [
    ['customer', () => ({ token: accessTokenFor(USER_ID) }), 'ADMIN_REQUIRED'],
    ['store account with an active seller', () => asSeller(), 'STORE_ACCOUNT_RESTRICTED'],
  ]) {
    test(`${label} refuses a ${who} with 403 ${code}`, async () => {
      stubActiveSeller();
      const res = await send(route.method, route.path, { ...options(), body: route.body });
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, code);
    });
  }

  test(`${label} refuses an admin with no linked active seller (403 ADMIN_SELLER_REQUIRED)`, async () => {
    stubAdminSeller(null);
    const res = await send(route.method, route.path, asAdmin({ body: route.body }));
    assert.equal(res.status, 403);
    assert.equal(res.body.error.code, 'ADMIN_SELLER_REQUIRED');
    assert.equal(res.body.error.message, 'Elegí qué vendedor sos en Vendedores para cerrar pedidos y marcar entregas');
  });

  test(`${label} refuses when the main store is missing or inactive (403 STORE_INACTIVE)`, async () => {
    for (const store of [null, { ...MAIN_STORE, activa: false }]) {
      stubAdminSeller(undefined, store);
      const res = await send(route.method, route.path, asAdmin({ body: route.body }));
      assert.equal(res.status, 403);
      assert.equal(res.body.error.code, 'STORE_INACTIVE');
    }
  });
}

test('GET /api/pos-admin/pedidos lists the web orders of the main store, for the linked seller', async () => {
  const { linked, storeFilters } = stubAdminSeller();
  const list = stub(ventaService, 'listWebOrders', spy([{ _id: ORDER_ID }]));

  const res = await send('get', '/api/pos-admin/pedidos', asAdmin());

  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data, [{ _id: ORDER_ID }]);
  assert.equal(String(linked.calls[0][0]), ADMIN_ID);
  assert.deepEqual(storeFilters, [{ principal: true }]);
  assert.equal(String(list.calls[0][0]._id), SUCURSAL_ID);
});

test('POST /api/pos-admin/pedidos/:id/cerrar closes the order as the linked seller, with the same validation as the store', async () => {
  stubAdminSeller();
  const close = stub(ventaService, 'closeWebOrder', spy({ _id: 'v1' }));
  const path = `/api/pos-admin/pedidos/${ORDER_ID}/cerrar`;

  for (const [p, body] of [
    ['/api/pos-admin/pedidos/abc/cerrar', { medioPago: 'efectivo' }],
    [path, { medioPago: 'bitcoin' }],
    [path, { medioPago: 'efectivo', costoEnvio: '800' }],
  ]) {
    const bad = await send('post', p, asAdmin({ body }));
    assert.equal(bad.status, 400, JSON.stringify(body));
  }
  assert.equal(close.calls.length, 0);

  const res = await send('post', path, asAdmin({ body: { medioPago: 'transferencia', costoEnvio: 800, vendedor: 'otro' } }));

  assert.equal(res.status, 201);
  const [args] = close.calls[0];
  assert.deepEqual(Object.keys(args).sort(), ['costoEnvio', 'medioPago', 'pedidoId', 'sucursal', 'vendedor']);
  assert.deepEqual(args.vendedor, { _id: VENDEDOR_ID, nombre: 'Juani' });
  assert.equal(String(args.sucursal._id), SUCURSAL_ID);
  assert.equal(args.pedidoId, ORDER_ID);
  assert.equal(args.medioPago, 'transferencia');
  assert.equal(args.costoEnvio, 800);
});

test('GET /api/pos-admin/envios and POST /api/pos-admin/envios/:ventaId/entregado act on the main store as the linked seller', async () => {
  stubAdminSeller();
  const list = stub(ventaService, 'listDeliveries', spy([{ _id: DELIVERY_ID }]));
  const mark = stub(ventaService, 'markDelivered', spy({ _id: DELIVERY_ID, entrega: { estado: 'entregado' } }));

  const listed = await send('get', '/api/pos-admin/envios', asAdmin());
  assert.equal(listed.status, 200);
  assert.equal(String(list.calls[0][0]._id), SUCURSAL_ID);

  const bad = await send('post', '/api/pos-admin/envios/abc/entregado', asAdmin());
  assert.equal(bad.status, 400);

  const res = await send('post', `/api/pos-admin/envios/${DELIVERY_ID}/entregado`, asAdmin({ body: { entregadoPor: 'otro' } }));
  assert.equal(res.status, 200);
  assert.deepEqual(mark.calls[0][0].vendedor, { _id: VENDEDOR_ID, nombre: 'Juani' });
  assert.equal(String(mark.calls[0][0].sucursal._id), SUCURSAL_ID);
  assert.equal(mark.calls.length, 1);
});

test('an admin still cannot use the store routes of the sales mode', async () => {
  stubAdminSeller();
  const res = await send('get', '/api/pos/envios', asAdmin());
  assert.equal(res.status, 403);
  assert.equal(res.body.error.code, 'STORE_ACCOUNT_REQUIRED');
});
