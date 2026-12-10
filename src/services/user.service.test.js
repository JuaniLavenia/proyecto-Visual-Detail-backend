const { test, beforeEach, afterEach } = require('node:test');
const assert = require('node:assert/strict');

const User = require('../models/User');
const Order = require('../models/Order');
const CartItem = require('../models/Cart');
const Favorite = require('../models/Favorite');
const userService = require('./user.service');
const { buildUserFilter } = userService;

const original = {
  find: User.find,
  countDocuments: User.countDocuments,
  findById: User.findById,
  exists: User.exists,
  deleteOne: User.deleteOne,
  updateMany: User.updateMany,
  startSession: User.startSession,
  orderExists: Order.exists,
  cartDeleteMany: CartItem.deleteMany,
  favoriteDeleteMany: Favorite.deleteMany,
};

let received;
let countsByFilter;
let docsById;
let takenEmails;
let ordersByUser;

beforeEach(() => {
  received = { find: [], count: [], deleted: [], cartDeleted: [], favoritesDeleted: [], exists: [], touched: [], sessions: [] };
  countsByFilter = {};
  docsById = {};
  takenEmails = new Set();
  ordersByUser = new Set();
  User.findById = async (id) => docsById[String(id)] ?? null;
  User.exists = async (filter) => {
    received.exists.push(filter);
    return takenEmails.has(filter.email) ? { _id: 'other' } : null;
  };
  User.deleteOne = async (filter) => {
    received.deleted.push(filter);
    return { deletedCount: 1 };
  };
  Order.exists = async (filter) => (ordersByUser.has(String(filter.usuario)) ? { _id: 'o1' } : null);
  CartItem.deleteMany = async (filter) => {
    received.cartDeleted.push(filter);
    return { deletedCount: 2 };
  };
  Favorite.deleteMany = async (filter) => {
    received.favoritesDeleted.push(filter);
    return { deletedCount: 1 };
  };
  User.find = (filter) => {
    received.find.push(filter);
    const chain = {
      select: (projection) => {
        received.select = projection;
        return chain;
      },
      sort: (sort) => {
        received.sort = sort;
        return chain;
      },
      skip: (skip) => {
        received.skip = skip;
        return chain;
      },
      limit: (limit) => {
        received.limit = limit;
        return chain;
      },
      session: () => chain,
      lean: async () => [{ _id: 'u1', email: 'a@mail.com' }],
    };
    return chain;
  };
  User.updateMany = async (filter) => {
    received.touched.push(filter);
    return { modifiedCount: 1 };
  };
  // Default transaction stub: every operation succeeds and commits
  User.startSession = async () => {
    const session = {
      active: false,
      committed: false,
      startTransaction() { this.active = true; },
      inTransaction() { return this.active; },
      async commitTransaction() { this.active = false; this.committed = true; },
      async abortTransaction() { this.active = false; },
      async endSession() {},
    };
    received.sessions.push(session);
    return session;
  };
  User.countDocuments = async (filter) => {
    received.count.push(filter);
    return countsByFilter[JSON.stringify(filter)] ?? 0;
  };
});

afterEach(() => {
  User.find = original.find;
  User.countDocuments = original.countDocuments;
  User.findById = original.findById;
  User.exists = original.exists;
  User.deleteOne = original.deleteOne;
  User.updateMany = original.updateMany;
  User.startSession = original.startSession;
  Order.exists = original.orderExists;
  CartItem.deleteMany = original.cartDeleteMany;
  Favorite.deleteMany = original.favoriteDeleteMany;
  delete User.prototype.save;
});

const ACTOR_ID = '64b7f0c2a1b2c3d4e5f60701';
const TARGET_ID = '64b7f0c2a1b2c3d4e5f60702';
const ACTIVE_ADMINS_FILTER = JSON.stringify({ role: 'admin', isActive: { $ne: false } });

const addDoc = (overrides = {}) => {
  const doc = {
    _id: TARGET_ID,
    id: TARGET_ID,
    email: 'target@mail.com',
    name: 'Target',
    role: 'minorista',
    isActive: true,
    refreshToken: 'stored-refresh',
    saveCount: 0,
    async save() {
      this.saveCount += 1;
      return this;
    },
    toJSON() {
      const { email, name, role, isActive } = this;
      return { _id: this._id, email, name, role, isActive };
    },
    ...overrides,
  };
  docsById[String(doc._id)] = doc;
  return doc;
};

const setActiveAdmins = (count) => {
  countsByFilter[ACTIVE_ADMINS_FILTER] = count;
};

// ---------- buildUserFilter ----------

test('buildUserFilter returns an empty filter without params', () => {
  assert.deepEqual(buildUserFilter(), {});
  assert.deepEqual(buildUserFilter({ search: '   ' }), {});
});

test('buildUserFilter matches email OR name with an escaped, case-insensitive search', () => {
  const filter = buildUserFilter({ search: ' a.b+ ' });

  const regex = { $regex: 'a\\.b\\+', $options: 'i' };
  assert.deepEqual(filter, { $or: [{ email: regex }, { name: regex }] });
  // The escaped pattern matches the literal text only
  assert.ok(new RegExp(regex.$regex, 'i').test('A.B+'));
  assert.ok(!new RegExp(regex.$regex, 'i').test('axbb'));
});

test('buildUserFilter filters by a known role and ignores unknown ones', () => {
  assert.deepEqual(buildUserFilter({ role: 'mayorista' }), { role: 'mayorista' });
  assert.deepEqual(buildUserFilter({ role: { $ne: 'x' } }), {});
});

test('buildUserFilter treats legacy users without isActive as active', () => {
  assert.deepEqual(buildUserFilter({ status: 'active' }), { isActive: { $ne: false } });
  assert.deepEqual(buildUserFilter({ status: 'inactive' }), { isActive: false });
  assert.deepEqual(buildUserFilter({ status: 'other' }), {});
});

test('buildUserFilter combines search, role and status', () => {
  const filter = buildUserFilter({ search: 'ana', role: 'admin', status: 'inactive' });

  assert.deepEqual(filter, {
    role: 'admin',
    isActive: false,
    $or: [
      { email: { $regex: 'ana', $options: 'i' } },
      { name: { $regex: 'ana', $options: 'i' } },
    ],
  });
});

// ---------- list ----------

test('list paginates with the same filter for find and count and hides secrets', async () => {
  countsByFilter[JSON.stringify({ role: 'minorista' })] = 45;

  const result = await userService.list({ page: 3, limit: 20, role: 'minorista' });

  assert.deepEqual(received.find, [{ role: 'minorista' }]);
  assert.deepEqual(received.count[0], { role: 'minorista' });
  assert.equal(received.skip, 40);
  assert.equal(received.limit, 20);
  assert.equal(received.select, '-password -refreshToken');
  assert.deepEqual(result.users, [{ _id: 'u1', email: 'a@mail.com' }]);
  assert.equal(result.total, 45);
  assert.equal(result.page, 3);
  assert.equal(result.limit, 20);
  assert.equal(result.totalPages, 3);
});

test('list defaults to page 1, limit 20 and newest first with an _id tie-break', async () => {
  const result = await userService.list();

  assert.equal(received.skip, 0);
  assert.equal(received.limit, 20);
  assert.deepEqual(received.sort, { createdAt: -1, _id: -1 });
  assert.equal(result.totalPages, 0);
});

test('list sorts by email when asked and falls back to newest for unknown sorts', async () => {
  await userService.list({ sort: 'email' });
  assert.deepEqual(received.sort, { email: 1, _id: 1 });

  await userService.list({ sort: 'password' });
  assert.deepEqual(received.sort, { createdAt: -1, _id: -1 });
});

// ---------- getCounts ----------

test('getCounts computes KPIs over all users, counting legacy users as active', async () => {
  countsByFilter[JSON.stringify({})] = 10;
  countsByFilter[JSON.stringify({ role: 'admin' })] = 2;
  countsByFilter[JSON.stringify({ role: 'mayorista' })] = 3;
  countsByFilter[JSON.stringify({ role: 'minorista' })] = 5;
  countsByFilter[JSON.stringify({ role: 'sucursal' })] = 0;
  countsByFilter[JSON.stringify({ isActive: false })] = 4;

  const counts = await userService.getCounts();

  assert.deepEqual(counts, {
    total: 10,
    admins: 2,
    mayoristas: 3,
    minoristas: 5,
    sucursales: 0,
    active: 6,
    inactive: 4,
  });
});

// ---------- createByAdmin ----------

const stubSave = () => {
  const saved = [];
  User.prototype.save = async function () {
    saved.push(this);
    return this;
  };
  return saved;
};

test('createByAdmin saves a normalized user with a random high-entropy password', async () => {
  const saved = stubSave();

  const user = await userService.createByAdmin({ email: ' Ana@Mail.com ', name: 'Ana', role: 'mayorista' });

  assert.equal(saved.length, 1, 'goes through save() so the pre-save hook hashes');
  assert.equal(user.email, 'ana@mail.com');
  assert.equal(user.name, 'Ana');
  assert.equal(user.role, 'mayorista');
  assert.match(user.password, /^[0-9a-f]{64}$/);
  assert.equal(user.toJSON().password, undefined);
  assert.deepEqual(received.exists, [{ email: 'ana@mail.com' }]);
});

test('createByAdmin defaults the role to minorista and never reuses a password', async () => {
  stubSave();

  const first = await userService.createByAdmin({ email: 'a@mail.com' });
  const second = await userService.createByAdmin({ email: 'b@mail.com' });

  assert.equal(first.role, 'minorista');
  assert.notEqual(first.password, second.password);
});

test('createByAdmin rejects a registered email with 409 EMAIL_IN_USE', async () => {
  const saved = stubSave();
  takenEmails.add('ana@mail.com');

  await assert.rejects(userService.createByAdmin({ email: 'ANA@mail.com' }), {
    statusCode: 409,
    code: 'EMAIL_IN_USE',
  });
  assert.equal(saved.length, 0);
});

test('createByAdmin maps a duplicate key race on save to 409 EMAIL_IN_USE', async () => {
  User.prototype.save = async () => {
    const err = new Error('E11000 duplicate key');
    err.name = 'MongoServerError';
    err.code = 11000;
    throw err;
  };

  await assert.rejects(userService.createByAdmin({ email: 'ana@mail.com' }), {
    statusCode: 409,
    code: 'EMAIL_IN_USE',
  });
});

// ---------- updateByAdmin ----------

test('updateByAdmin applies the changes through save() and returns the user', async () => {
  const doc = addDoc();

  const result = await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { name: 'Nuevo', email: 'NEW@mail.com ' });

  assert.equal(doc.saveCount, 1);
  assert.equal(doc.name, 'Nuevo');
  assert.equal(doc.email, 'new@mail.com');
  assert.equal(doc.refreshToken, 'stored-refresh', 'profile edits keep the session');
  assert.deepEqual(received.exists, [{ email: 'new@mail.com', _id: { $ne: TARGET_ID } }]);
  assert.equal(result.email, 'new@mail.com');
});

test('updateByAdmin revokes the session when the role changes', async () => {
  const doc = addDoc();

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'mayorista' });

  assert.equal(doc.role, 'mayorista');
  assert.equal(doc.refreshToken, null);
  assert.equal(doc.saveCount, 1);
});

test('updateByAdmin revokes the session when the user is deactivated', async () => {
  const doc = addDoc();

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { isActive: false });

  assert.equal(doc.isActive, false);
  assert.equal(doc.refreshToken, null);
});

test('updateByAdmin reactivates without touching the session', async () => {
  const doc = addDoc({ isActive: false, refreshToken: null });

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { isActive: true });

  assert.equal(doc.isActive, true);
  assert.equal(doc.saveCount, 1);
});

test('updateByAdmin rejects an email used by another user with 409 EMAIL_IN_USE', async () => {
  const doc = addDoc();
  takenEmails.add('taken@mail.com');

  await assert.rejects(userService.updateByAdmin(TARGET_ID, ACTOR_ID, { email: 'taken@mail.com' }), {
    statusCode: 409,
    code: 'EMAIL_IN_USE',
  });
  assert.equal(doc.saveCount, 0);
});

test('updateByAdmin rejects an unknown user with 404 USER_NOT_FOUND', async () => {
  await assert.rejects(userService.updateByAdmin(TARGET_ID, ACTOR_ID, { name: 'x' }), {
    statusCode: 404,
    code: 'USER_NOT_FOUND',
  });
});

// ---------- self guard ----------

test('an admin cannot deactivate, demote or delete their own account', async () => {
  const self = addDoc({ _id: ACTOR_ID, id: ACTOR_ID, role: 'admin' });
  setActiveAdmins(5);

  for (const change of [{ isActive: false }, { role: 'minorista' }]) {
    await assert.rejects(userService.updateByAdmin(ACTOR_ID, ACTOR_ID, change), {
      statusCode: 403,
      code: 'SELF_ACTION_FORBIDDEN',
    });
  }
  await assert.rejects(userService.deleteByAdmin(ACTOR_ID, ACTOR_ID), {
    statusCode: 403,
    code: 'SELF_ACTION_FORBIDDEN',
  });
  assert.equal(self.saveCount, 0);
  assert.deepEqual(received.deleted, []);
});

test('an admin can still edit the name and email of their own account', async () => {
  const self = addDoc({ _id: ACTOR_ID, id: ACTOR_ID, role: 'admin' });

  await userService.updateByAdmin(ACTOR_ID, ACTOR_ID, { name: 'Yo', role: 'admin', isActive: true });

  assert.equal(self.name, 'Yo');
  assert.equal(self.saveCount, 1);
  assert.equal(self.refreshToken, 'stored-refresh');
});

// ---------- last admin guard ----------

test('the last active admin cannot be demoted, deactivated or deleted', async () => {
  const lastAdmin = addDoc({ role: 'admin' });
  setActiveAdmins(1);

  for (const change of [{ role: 'mayorista' }, { isActive: false }]) {
    await assert.rejects(userService.updateByAdmin(TARGET_ID, ACTOR_ID, change), {
      statusCode: 409,
      code: 'LAST_ADMIN',
    });
  }
  await assert.rejects(userService.deleteByAdmin(TARGET_ID, ACTOR_ID), {
    statusCode: 409,
    code: 'LAST_ADMIN',
  });
  assert.equal(lastAdmin.saveCount, 0);
  assert.equal(lastAdmin.role, 'admin');
  assert.deepEqual(received.deleted, []);
  assert.ok(received.count.some((f) => JSON.stringify(f) === ACTIVE_ADMINS_FILTER));
});

test('an admin can be demoted while another active admin remains', async () => {
  const doc = addDoc({ role: 'admin' });
  setActiveAdmins(2);

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'minorista' });

  assert.equal(doc.role, 'minorista');
  assert.equal(doc.refreshToken, null);
});

test('an inactive admin is not counted as the last admin', async () => {
  const doc = addDoc({ role: 'admin', isActive: false });
  setActiveAdmins(1);

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'minorista' });

  assert.equal(doc.role, 'minorista');
});

// ---------- updateRole (PUT /users/:id/role retrofit) ----------

test('updateRole saves the new role and revokes the session', async () => {
  const doc = addDoc();

  const result = await userService.updateRole(TARGET_ID, ACTOR_ID, 'admin');

  assert.equal(doc.role, 'admin');
  assert.equal(doc.refreshToken, null);
  assert.equal(doc.saveCount, 1);
  assert.equal(result.role, 'admin');
});

test('updateRole applies the self and last-admin guards', async () => {
  addDoc({ _id: ACTOR_ID, id: ACTOR_ID, role: 'admin' });
  addDoc({ role: 'admin' });
  setActiveAdmins(1);

  await assert.rejects(userService.updateRole(ACTOR_ID, ACTOR_ID, 'minorista'), {
    code: 'SELF_ACTION_FORBIDDEN',
  });
  await assert.rejects(userService.updateRole(TARGET_ID, ACTOR_ID, 'minorista'), {
    code: 'LAST_ADMIN',
  });
});

// ---------- deleteByAdmin ----------

test('deleteByAdmin refuses a user with orders with 409 USER_HAS_ORDERS', async () => {
  addDoc();
  ordersByUser.add(TARGET_ID);

  await assert.rejects(userService.deleteByAdmin(TARGET_ID, ACTOR_ID), (err) => {
    assert.equal(err.statusCode, 409);
    assert.equal(err.code, 'USER_HAS_ORDERS');
    assert.match(err.message, /desactiv/i);
    return true;
  });
  assert.deepEqual(received.deleted, []);
  assert.deepEqual(received.cartDeleted, []);
});

test('deleteByAdmin removes a user without orders plus their cart and favorites', async () => {
  addDoc();

  await userService.deleteByAdmin(TARGET_ID, ACTOR_ID);

  assert.deepEqual(received.deleted, [{ _id: TARGET_ID }]);
  assert.deepEqual(received.cartDeleted, [{ userId: TARGET_ID }]);
  assert.deepEqual(received.favoritesDeleted, [{ userId: TARGET_ID }]);
});

test('deleteByAdmin rejects an unknown user with 404 USER_NOT_FOUND', async () => {
  await assert.rejects(userService.deleteByAdmin(TARGET_ID, ACTOR_ID), {
    statusCode: 404,
    code: 'USER_NOT_FOUND',
  });
});

test('legacy findAll and delete helpers are gone', () => {
  assert.equal(userService.findAll, undefined);
  assert.equal(userService.delete, undefined);
});

// ---------- atomic last-admin guard ----------

const OTHER_ADMIN_ID = '64b7f0c2a1b2c3d4e5f60703';

// Minimal model of MongoDB transactions: reads see committed data, and a
// document already written by another transaction (pending, or committed after
// this one started) aborts the write with a TransientTransactionError
// WriteConflict (first writer wins).
const createTxnStore = (adminIds) => {
  let commitSeq = 0;
  const docs = new Map(
    adminIds.map((id) => [id, { role: 'admin', isActive: true, deleted: false, committedAt: 0, pendingBy: null }])
  );

  const writeConflict = () => {
    const err = new Error('WriteConflict');
    err.code = 112;
    err.errorLabels = ['TransientTransactionError'];
    err.hasErrorLabel = (label) => err.errorLabels.includes(label);
    return err;
  };

  const write = (session, id, changes) => {
    const doc = docs.get(String(id));
    if ((doc.pendingBy && doc.pendingBy !== session) || doc.committedAt > session.startedAt) {
      throw writeConflict();
    }
    doc.pendingBy = session;
    session.pending.set(String(id), { ...(session.pending.get(String(id)) || {}), ...changes });
  };

  const startSession = async () => ({
    pending: new Map(),
    active: false,
    startTransaction() {
      this.active = true;
      this.startedAt = commitSeq;
    },
    inTransaction() {
      return this.active;
    },
    async commitTransaction() {
      commitSeq += 1;
      for (const [id, changes] of this.pending) {
        Object.assign(docs.get(id), changes, { committedAt: commitSeq, pendingBy: null });
      }
      this.pending.clear();
      this.active = false;
    },
    async abortTransaction() {
      for (const id of this.pending.keys()) {
        docs.get(id).pendingBy = null;
      }
      this.pending.clear();
      this.active = false;
    },
    async endSession() {},
  });

  const activeAdminIds = () =>
    [...docs].filter(([, d]) => !d.deleted && d.role === 'admin' && d.isActive !== false).map(([id]) => id);

  return { write, startSession, activeAdminIds };
};

// Both guarded transactions read the other admins before either one writes:
// the interleaving a check-then-act guard cannot survive.
const installRace = (store, readers = 2) => {
  const waiting = [];
  const bothRead = () =>
    new Promise((resolve) => {
      waiting.push(resolve);
      if (waiting.length === readers) waiting.forEach((release) => release());
    });

  User.startSession = store.startSession;
  User.find = (filter) => {
    const chain = {
      select: () => chain,
      session: () => chain,
      lean: async () => {
        const admins = store.activeAdminIds().map((id) => ({ _id: id }));
        await bothRead();
        return admins;
      },
    };
    return chain;
  };
  // Like MongoDB's $in scan on _id: documents are written in ascending _id order
  User.updateMany = async (filter, update, options) => {
    [...filter._id.$in].sort().forEach((id) => store.write(options.session, id, {}));
    return { modifiedCount: filter._id.$in.length };
  };
  User.deleteOne = async (filter, options) => {
    store.write(options.session, filter._id, { deleted: true });
    return { deletedCount: 1 };
  };
};

const addTxnAdmin = (store, id) =>
  addDoc({
    _id: id,
    id,
    email: `${id}@mail.com`,
    role: 'admin',
    async save(options) {
      this.saveCount += 1;
      store.write(options.session, this._id, { role: this.role, isActive: this.isActive });
      return this;
    },
  });

test('two concurrent demotions of the last two admins: the second write is refused', async () => {
  const store = createTxnStore([TARGET_ID, OTHER_ADMIN_ID]);
  installRace(store);
  addTxnAdmin(store, TARGET_ID);
  addTxnAdmin(store, OTHER_ADMIN_ID);
  setActiveAdmins(2); // both pre-checks see two active admins

  const results = await Promise.allSettled([
    userService.updateByAdmin(TARGET_ID, OTHER_ADMIN_ID, { role: 'minorista' }),
    userService.updateByAdmin(OTHER_ADMIN_ID, TARGET_ID, { isActive: false }),
  ]);

  const rejected = results.filter((r) => r.status === 'rejected');
  assert.equal(results.filter((r) => r.status === 'fulfilled').length, 1);
  assert.equal(rejected.length, 1);
  assert.equal(rejected[0].reason.statusCode, 409);
  assert.equal(rejected[0].reason.code, 'CONCURRENT_UPDATE');
  assert.equal(store.activeAdminIds().length, 1);
});

test('a concurrent delete and demotion of the last two admins never leave zero admins', async () => {
  const store = createTxnStore([TARGET_ID, OTHER_ADMIN_ID]);
  installRace(store);
  addTxnAdmin(store, TARGET_ID);
  addTxnAdmin(store, OTHER_ADMIN_ID);
  setActiveAdmins(2);

  const results = await Promise.allSettled([
    userService.deleteByAdmin(TARGET_ID, OTHER_ADMIN_ID),
    userService.updateByAdmin(OTHER_ADMIN_ID, TARGET_ID, { role: 'mayorista' }),
  ]);

  assert.equal(results.filter((r) => r.status === 'rejected').length, 1);
  assert.equal(store.activeAdminIds().length, 1);
});

test('the guard refuses at write time when no other active admin remains', async () => {
  const store = createTxnStore([TARGET_ID]);
  installRace(store, 1);
  const doc = addTxnAdmin(store, TARGET_ID);
  setActiveAdmins(2); // stale pre-check: the other admin is gone at write time

  await assert.rejects(userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'minorista' }), {
    statusCode: 409,
    code: 'LAST_ADMIN',
  });
  assert.equal(doc.saveCount, 0);
  assert.deepEqual(store.activeAdminIds(), [TARGET_ID]);
});

test('a guarded demotion touches the remaining admins and commits in one transaction', async () => {
  const doc = addDoc({ role: 'admin' });
  setActiveAdmins(2);

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'minorista' });

  assert.equal(doc.saveCount, 1);
  assert.equal(received.sessions.length, 1);
  assert.equal(received.sessions[0].committed, true);
  assert.deepEqual(received.touched, [{ _id: { $in: ['u1'] } }]);
});

test('changes that cannot remove an admin do not open a transaction', async () => {
  addDoc();
  addDoc({ _id: OTHER_ADMIN_ID, id: OTHER_ADMIN_ID, role: 'admin', isActive: false });

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'mayorista' });
  await userService.updateByAdmin(OTHER_ADMIN_ID, ACTOR_ID, { role: 'minorista' });
  await userService.deleteByAdmin(TARGET_ID, ACTOR_ID);

  assert.equal(received.sessions.length, 0);
});

// ---------- store accounts (role "sucursal") ----------

const Sucursal = require('../models/Sucursal');
const MAIN_STORE_ID = '64b7f0c2a1b2c3d4e5f60801';
const OTHER_STORE_ID = '64b7f0c2a1b2c3d4e5f60802';

const stubStores = (...ids) => {
  const restore = { findOne: Sucursal.findOne, exists: Sucursal.exists };
  Sucursal.findOne = () => ({ lean: async () => ({ _id: MAIN_STORE_ID, principal: true }) });
  Sucursal.exists = async (filter) => (ids.includes(String(filter._id)) ? { _id: filter._id } : null);
  return () => Object.assign(Sucursal, restore);
};

test('createByAdmin binds a store account to the main store when none is given', async (t) => {
  t.after(stubStores(MAIN_STORE_ID));
  stubSave();

  const user = await userService.createByAdmin({ email: 'local@mail.com', role: 'sucursal' });

  assert.equal(user.role, 'sucursal');
  assert.equal(String(user.sucursal), MAIN_STORE_ID);
});

test('createByAdmin binds a store account to the given store, and refuses an unknown one', async (t) => {
  t.after(stubStores(MAIN_STORE_ID, OTHER_STORE_ID));
  const saved = stubSave();

  const user = await userService.createByAdmin({ email: 'local2@mail.com', role: 'sucursal', sucursal: OTHER_STORE_ID });
  assert.equal(String(user.sucursal), OTHER_STORE_ID);

  await assert.rejects(
    userService.createByAdmin({ email: 'local3@mail.com', role: 'sucursal', sucursal: '64b7f0c2a1b2c3d4e5f60899' }),
    { statusCode: 400, code: 'SUCURSAL_NOT_FOUND' }
  );
  assert.equal(saved.length, 1);
});

test('createByAdmin ignores a store for any other role', async (t) => {
  t.after(stubStores(MAIN_STORE_ID));
  stubSave();

  const user = await userService.createByAdmin({ email: 'ana@mail.com', role: 'minorista', sucursal: MAIN_STORE_ID });

  assert.equal(user.sucursal, undefined);
});

test('updateByAdmin turning a user into a store account binds the main store and ends the session', async (t) => {
  t.after(stubStores(MAIN_STORE_ID));
  const doc = addDoc();

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'sucursal' });

  assert.equal(doc.role, 'sucursal');
  assert.equal(String(doc.sucursal), MAIN_STORE_ID);
  assert.equal(doc.refreshToken, null);
});

test('updateByAdmin moving a store account to another store ends its session', async (t) => {
  t.after(stubStores(MAIN_STORE_ID, OTHER_STORE_ID));
  const doc = addDoc({ role: 'sucursal', sucursal: MAIN_STORE_ID });

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { sucursal: OTHER_STORE_ID });

  assert.equal(String(doc.sucursal), OTHER_STORE_ID);
  assert.equal(doc.refreshToken, null);
});

test('updateByAdmin turning a store account into a customer unbinds the store', async (t) => {
  t.after(stubStores(MAIN_STORE_ID));
  const doc = addDoc({ role: 'sucursal', sucursal: MAIN_STORE_ID });

  await userService.updateByAdmin(TARGET_ID, ACTOR_ID, { role: 'minorista' });

  assert.equal(doc.role, 'minorista');
  assert.equal(doc.sucursal, undefined);
});

test('updateByAdmin refuses a store for an account that is not a store account', async (t) => {
  t.after(stubStores(MAIN_STORE_ID));
  const doc = addDoc();

  await assert.rejects(userService.updateByAdmin(TARGET_ID, ACTOR_ID, { sucursal: MAIN_STORE_ID }), {
    statusCode: 400,
    code: 'SUCURSAL_ONLY_FOR_STORE_ACCOUNTS',
  });
  assert.equal(doc.saveCount, 0);
});

test('getCounts also counts store accounts', async () => {
  countsByFilter[JSON.stringify({ role: 'sucursal' })] = 1;

  const counts = await userService.getCounts();

  assert.equal(counts.sucursales, 1);
});

test('createByAdmin stores the contact phone when given', async () => {
  stubSave();

  const user = await userService.createByAdmin({ email: 'c@mail.com', name: 'Caro', phone: '+5491145678901' });

  assert.equal(user.phone, '+5491145678901');
});
