// The integration harness drops its whole database: it must refuse anything
// that is not clearly a disposable test database, before connecting.
const { test } = require('node:test');
const assert = require('node:assert/strict');

const { testDatabase } = require('./harness');

const HOST = 'mongodb+srv://user:pass@cluster0.example.mongodb.net';

test('accepts a database ending in -it or -test', () => {
  assert.equal(testDatabase(`${HOST}/visual-it?retryWrites=true&w=majority`).dbName, 'visual-it');
  assert.equal(testDatabase(`${HOST}/visual-test`).dbName, 'visual-test');
});

test('refuses the production and QA databases', () => {
  for (const name of ['visualDetaling', 'visual-dev']) {
    assert.throws(() => testDatabase(`${HOST}/${name}?retryWrites=true`), /la BORRAN/);
  }
});

test('refuses a URI without a database or with a look-alike name', () => {
  for (const uri of [`${HOST}/`, HOST, `${HOST}/visual-it-prod`, `${HOST}/it`, `${HOST}/visual-testing`]) {
    assert.throws(() => testDatabase(uri), /la BORRAN/, uri);
  }
});

test('refuses a missing or malformed MONGODB_TEST_URI', () => {
  assert.throws(() => testDatabase(''), /Falta MONGODB_TEST_URI/);
  assert.throws(() => testDatabase('not a uri'), /no es una URI válida/);
});
