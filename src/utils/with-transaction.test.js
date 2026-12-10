const { test } = require('node:test');
const assert = require('node:assert/strict');

const { withTransaction, isTransientTransactionError } = require('./with-transaction');

// A model whose sessions record their lifecycle
const fakeModel = () => {
  const sessions = [];
  return {
    sessions,
    startSession: async () => {
      const events = [];
      sessions.push(events);
      let active = false;
      return {
        startTransaction: () => { active = true; events.push('start'); },
        inTransaction: () => active,
        commitTransaction: async () => { active = false; events.push('commit'); },
        abortTransaction: async () => { active = false; events.push('abort'); },
        endSession: async () => events.push('end'),
      };
    },
  };
};

// What the MongoDB driver throws when two transactions write the same document
const writeConflict = () =>
  Object.assign(new Error('WriteConflict'), {
    code: 112,
    hasErrorLabel: (label) => label === 'TransientTransactionError',
  });

test('commits and returns the work result', async () => {
  const Model = fakeModel();

  assert.equal(await withTransaction(Model, async () => 'done'), 'done');
  assert.deepEqual(Model.sessions, [['start', 'commit', 'end']]);
});

test('without retries a write conflict aborts and is rethrown', async () => {
  const Model = fakeModel();
  const conflict = writeConflict();

  await assert.rejects(withTransaction(Model, async () => { throw conflict; }), (err) => err === conflict);
  assert.deepEqual(Model.sessions, [['start', 'abort', 'end']]);
});

test('with retries a write conflict runs the work again in a new transaction', async () => {
  const Model = fakeModel();
  let attempts = 0;

  const result = await withTransaction(
    Model,
    async () => {
      attempts += 1;
      if (attempts < 3) throw writeConflict();
      return attempts;
    },
    { retries: 2 }
  );

  assert.equal(result, 3);
  assert.deepEqual(Model.sessions, [
    ['start', 'abort', 'end'],
    ['start', 'abort', 'end'],
    ['start', 'commit', 'end'],
  ]);
});

test('retries are bounded: the last write conflict is rethrown', async () => {
  const Model = fakeModel();

  await assert.rejects(
    withTransaction(Model, async () => { throw writeConflict(); }, { retries: 2 }),
    { code: 112 }
  );
  assert.equal(Model.sessions.length, 3);
});

test('a non-transient error is never retried', async () => {
  const Model = fakeModel();
  const outOfStock = Object.assign(new Error('No hay stock'), { code: 'OUT_OF_STOCK' });

  await assert.rejects(
    withTransaction(Model, async () => { throw outOfStock; }, { retries: 2 }),
    (err) => err === outOfStock
  );
  assert.equal(Model.sessions.length, 1);
});

test('isTransientTransactionError recognizes the driver label and the WriteConflict code', () => {
  assert.equal(isTransientTransactionError(writeConflict()), true);
  assert.equal(isTransientTransactionError({ code: 112 }), true);
  assert.equal(isTransientTransactionError({ hasErrorLabel: () => false, code: 11000 }), false);
  assert.equal(isTransientTransactionError(new Error('x')), false);
  assert.equal(isTransientTransactionError(undefined), false);
});

test('retries wait a growing, jittered delay so the losers do not collide again', async () => {
  const Model = fakeModel();
  const waits = [];
  let attempts = 0;

  await withTransaction(
    Model,
    async () => {
      attempts += 1;
      if (attempts < 4) throw writeConflict();
    },
    { retries: 4, backoffMs: 20, sleep: async (ms) => waits.push(ms), random: () => 0.5 }
  );

  // attempt n waits backoffMs * n plus up to backoffMs of jitter
  assert.deepEqual(waits, [30, 50, 70]);
});

test('no wait before the first attempt nor after the last failure', async () => {
  const Model = fakeModel();
  const waits = [];

  await assert.rejects(
    withTransaction(Model, async () => { throw writeConflict(); }, {
      retries: 1,
      backoffMs: 20,
      sleep: async (ms) => waits.push(ms),
      random: () => 0,
    }),
    { code: 112 }
  );
  assert.deepEqual(waits, [20]);
});

test('the wait stops growing at maxBackoffMs', async () => {
  const Model = fakeModel();
  const waits = [];
  let attempts = 0;

  await withTransaction(
    Model,
    async () => {
      attempts += 1;
      if (attempts < 7) throw writeConflict();
    },
    { retries: 10, backoffMs: 50, maxBackoffMs: 200, sleep: async (ms) => waits.push(ms), random: () => 0 }
  );

  assert.deepEqual(waits, [50, 100, 150, 200, 200, 200]);
});

test('retries stop once maxRetryMs has passed, even with retries left', async () => {
  const Model = fakeModel();
  let clock = 0;
  let attempts = 0;

  await assert.rejects(
    withTransaction(
      Model,
      async () => {
        attempts += 1;
        clock += 1000; // each attempt takes a second
        throw writeConflict();
      },
      { retries: 50, backoffMs: 0, maxRetryMs: 3500, now: () => clock, sleep: async () => {}, random: () => 0 }
    ),
    { code: 112 }
  );
  // Attempts at 1s, 2s, 3s still had time; after the 4th (4s) the budget is spent
  assert.equal(attempts, 4);
});
