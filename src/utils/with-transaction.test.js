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
