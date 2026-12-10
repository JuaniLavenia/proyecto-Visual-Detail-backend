const WRITE_CONFLICT = 112;

/**
 * True for errors MongoDB marks as safe to retry as a whole transaction,
 * typically a WriteConflict: another transaction wrote the same document
 * first (e.g. two orders taking stock of the same product).
 */
const isTransientTransactionError = (err) =>
  Boolean(err) &&
  ((typeof err.hasErrorLabel === 'function' && err.hasErrorLabel('TransientTransactionError')) ||
    err.code === WRITE_CONFLICT);

const defaultSleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const runOnce = async (Model, work) => {
  const session = await Model.startSession();
  try {
    session.startTransaction();
    const result = await work(session);
    await session.commitTransaction();
    return result;
  } catch (err) {
    if (session.inTransaction()) {
      await session.abortTransaction().catch(() => {});
    }
    throw err;
  } finally {
    await session.endSession();
  }
};

/**
 * Runs `work(session)` in a transaction: commits when it resolves, aborts and
 * rethrows when it fails. Requires a replica set (Atlas), like
 * withLastAdminGuard in user.service.
 *
 * No retry by default: a retried save() of a document built outside `work`
 * would send nothing. Pass `retries` only when `work` builds everything it
 * writes on each call; then a transient error (write conflict) runs it again
 * in a new transaction, at most `retries` more times.
 *
 * Before each retry it waits a growing delay (capped at `maxBackoffMs`) plus
 * random jitter: retried at once, the transactions that lost a conflict tend
 * to collide again with each other. Retries also stop once `maxRetryMs` has
 * passed since the first attempt, so a request never outlives its platform
 * timeout. A burst of orders for one product is served one at a time (each
 * holds the stock row until it commits), so the last one needs a time
 * budget, not just a few quick retries.
 *
 * @param {{retries?: number, backoffMs?: number, maxBackoffMs?: number, maxRetryMs?: number,
 *   sleep?: Function, random?: Function, now?: Function}} options
 *   `sleep`, `random` and `now` exist for tests.
 */
const withTransaction = async (
  Model,
  work,
  {
    retries = 0,
    backoffMs = 25,
    maxBackoffMs = Infinity,
    maxRetryMs = Infinity,
    sleep = defaultSleep,
    random = Math.random,
    now = Date.now,
  } = {}
) => {
  const startedAt = now();
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runOnce(Model, work);
    } catch (err) {
      const outOfTime = now() - startedAt >= maxRetryMs;
      if (attempt >= retries || outOfTime || !isTransientTransactionError(err)) throw err;
      const wait = Math.min(backoffMs * (attempt + 1), maxBackoffMs);
      await sleep(Math.round(wait + random() * backoffMs));
    }
  }
};

// Retry policy for request transactions on shared stock (web orders, store
// sales). Concurrent writers of one product are served one at a time (each
// takes over a second on Atlas), so the losers retry within a time budget
// that stays below the 10 s Netlify Functions timeout.
const STOCK_TRANSACTION_RETRY = Object.freeze({
  retries: 30,
  backoffMs: 50,
  maxBackoffMs: 200,
  maxRetryMs: 6000,
});

module.exports = { withTransaction, isTransientTransactionError, STOCK_TRANSACTION_RETRY };
