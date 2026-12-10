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
 * @param {{retries?: number}} options
 */
const withTransaction = async (Model, work, { retries = 0 } = {}) => {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await runOnce(Model, work);
    } catch (err) {
      if (attempt >= retries || !isTransientTransactionError(err)) throw err;
    }
  }
};

module.exports = { withTransaction, isTransientTransactionError };
