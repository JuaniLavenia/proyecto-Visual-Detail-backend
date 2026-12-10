/**
 * Integration test harness: runs the real services against a real MongoDB
 * replica set (Atlas), to check what the unit tests can only stub:
 * transactions, write conflicts, unique indexes and the migration script.
 *
 * Safety: it connects ONLY to MONGODB_TEST_URI (never MONGODB_URI, which may
 * point at production) and refuses any database whose name does not end in
 * "-it" or "-test", because it DROPS that whole database before and after.
 * Credentials that also reach production make this guard mandatory.
 *
 *   $env:MONGODB_TEST_URI="mongodb+srv://user:pass@host/visual-it?retryWrites=true&w=majority"
 *   pnpm test:integration
 *
 * MONGODB_TEST_URI may also live in .env; a value set in the shell wins.
 */

// Only MONGODB_TEST_URI is ever read from it; dotenv never overrides a variable already set
require('dotenv').config();
process.env.NODE_ENV = 'test';

const mongoose = require('mongoose');

const TEST_DB_NAME = /^[\w-]+-(it|test)$/;

/**
 * Reads and checks MONGODB_TEST_URI. Throws, before any connection, when it
 * is missing or names a database that is not clearly disposable.
 * @returns {{uri: string, dbName: string}}
 */
const testDatabase = (uri = process.env.MONGODB_TEST_URI) => {
  if (!uri) {
    throw new Error(
      'Falta MONGODB_TEST_URI. Apuntala a una base descartable que termine en "-it" o "-test" (nunca a QA ni a producción).'
    );
  }
  let dbName;
  try {
    dbName = decodeURIComponent(new URL(uri).pathname.replace(/^\//, ''));
  } catch {
    throw new Error('MONGODB_TEST_URI no es una URI válida');
  }
  if (!TEST_DB_NAME.test(dbName)) {
    throw new Error(
      `MONGODB_TEST_URI apunta a la base "${dbName || '(ninguna)'}": los tests de integración la BORRAN, así que solo aceptan una base que termine en "-it" o "-test".`
    );
  }
  return { uri, dbName };
};

/** Connects to the test database and leaves it empty. */
const connect = async () => {
  const { uri, dbName } = testDatabase();
  mongoose.set('bufferCommands', false);
  await mongoose.connect(uri, { serverSelectionTimeoutMS: 15000, autoIndex: false, autoCreate: false });
  if (mongoose.connection.db.databaseName !== dbName) {
    throw new Error(`Conectado a "${mongoose.connection.db.databaseName}" en vez de "${dbName}": se aborta`);
  }
  await mongoose.connection.db.dropDatabase();
  return { uri, dbName };
};

/** Drops the test database and disconnects. */
const disconnect = async () => {
  if (mongoose.connection.readyState === 1) {
    await mongoose.connection.db.dropDatabase();
  }
  await mongoose.disconnect();
};

/**
 * Creates the collections and indexes of `models`: a transaction cannot
 * build indexes, and the unique ones are part of what is being tested.
 */
const createCollections = async (models) => {
  for (const Model of models) {
    try {
      await Model.createCollection();
    } catch (err) {
      if (err.code !== 48) throw err; // NamespaceExists
    }
    await Model.createIndexes();
  }
};

module.exports = { testDatabase, connect, disconnect, createCollections };
