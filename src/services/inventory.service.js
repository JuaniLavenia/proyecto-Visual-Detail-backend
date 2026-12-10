/**
 * Inventory Service
 * Stock per store (sucursal). Inventario is the source of truth and every
 * change is recorded in MovimientoStock. Product.stock is a mirror of the
 * main store's stock, the one the web store sells from, so the catalog
 * filters, stats and the product API keep reading it unchanged.
 *
 * This module is the only writer of stock: every function takes the caller's
 * session so the stock changes commit or roll back with the rest of the work.
 */

const Producto = require('../models/Product');
const Sucursal = require('../models/Sucursal');
const Inventario = require('../models/Inventario');
const MovimientoStock = require('../models/MovimientoStock');
const { AppError } = require('../middleware/error.middleware');

const MAIN_STORE_NAME = 'Local principal';

const isValidQuantity = (cantidad) => Number.isInteger(cantidad) && cantidad >= 0;

/**
 * The main store, created on first use. The unique partial index on
 * `principal` makes a concurrent creation fail instead of making two.
 */
const getMainStore = (session) =>
  Sucursal.findOneAndUpdate(
    { principal: true },
    { $setOnInsert: { nombre: MAIN_STORE_NAME, principal: true, activa: true } },
    { upsert: true, new: true, session }
  ).lean();

/**
 * Sets the stock of products at the main store to absolute quantities,
 * records an `ajuste` movement for each one that changed and mirrors the
 * quantity into Product.stock.
 *
 * @param {Array<{productId, cantidad: number}>} entries
 * @param {{session, motivo: string}} options
 * @returns {Promise<Array<object>>} the movements recorded
 */
const setMainStock = async (entries, { session, motivo }) => {
  if (entries.length === 0) return [];

  const invalid = entries.find(({ cantidad }) => !isValidQuantity(cantidad));
  if (invalid) {
    throw new AppError('El stock debe ser un número entero mayor o igual a 0', 400, 'INVALID_STOCK');
  }

  const store = await getMainStore(session);
  const productIds = entries.map(({ productId }) => productId);

  const current = await Inventario.find(
    { sucursal: store._id, producto: { $in: productIds } },
    { producto: 1, cantidad: 1 },
    { session }
  ).lean();
  const previousByProduct = new Map(current.map((row) => [String(row.producto), row.cantidad]));

  const movements = [];
  for (const { productId, cantidad } of entries) {
    const change = cantidad - (previousByProduct.get(String(productId)) ?? 0);
    if (change !== 0) {
      movements.push({
        producto: productId,
        sucursal: store._id,
        tipo: 'ajuste',
        cantidad: change,
        saldo: cantidad,
        motivo,
      });
    }
  }

  await Inventario.bulkWrite(
    entries.map(({ productId, cantidad }) => ({
      updateOne: {
        filter: { producto: productId, sucursal: store._id },
        update: { $set: { cantidad } },
        upsert: true,
      },
    })),
    { session }
  );

  if (movements.length > 0) {
    await MovimientoStock.insertMany(movements, { session });
  }

  await Producto.bulkWrite(
    entries.map(({ productId, cantidad }) => ({
      updateOne: { filter: { _id: productId }, update: { $set: { stock: cantidad } } },
    })),
    { session }
  );

  return movements;
};

// Records the movements and mirrors each resulting balance into Product.stock
const recordMoves = async (movements, session) => {
  if (movements.length === 0) return;
  await MovimientoStock.insertMany(movements, { session });
  await Producto.bulkWrite(
    movements.map(({ producto, saldo }) => ({
      updateOne: { filter: { _id: producto }, update: { $set: { stock: saldo } } },
    })),
    { session }
  );
};

const describeShortage = ({ nombre, disponible }) =>
  `${nombre} (${disponible > 0 ? `quedan ${disponible}` : 'sin stock'})`;

/**
 * Takes stock for an order at the main store. Each line is decremented only
 * while enough stock remains (one conditional update, safe under concurrent
 * orders). If any line falls short it rejects with 409 OUT_OF_STOCK naming
 * every short product; the caller's transaction then rolls back the lines
 * already taken.
 *
 * @param {Array<{productId, nombre: string, cantidad: number}>} lines - one per product
 * @param {{session, motivo: string}} options
 * @returns {Promise<Array<object>>} the `reserva` movements recorded
 */
const reserveMainStock = async (lines, { session, motivo }) => {
  if (lines.length === 0) return [];
  const store = await getMainStore(session);

  const movements = [];
  const short = [];
  for (const { productId, nombre, cantidad } of lines) {
    const row = await Inventario.findOneAndUpdate(
      { producto: productId, sucursal: store._id, cantidad: { $gte: cantidad } },
      { $inc: { cantidad: -cantidad } },
      { new: true, session }
    ).lean();
    if (row) {
      movements.push({ producto: productId, sucursal: store._id, tipo: 'reserva', cantidad: -cantidad, saldo: row.cantidad, motivo });
    } else {
      short.push({ productId, nombre });
    }
  }

  if (short.length > 0) {
    const rows = await Inventario.find(
      { sucursal: store._id, producto: { $in: short.map(({ productId }) => productId) } },
      { producto: 1, cantidad: 1 },
      { session }
    ).lean();
    const available = new Map(rows.map((row) => [String(row.producto), row.cantidad]));
    const detail = short
      .map(({ productId, nombre }) => describeShortage({ nombre, disponible: available.get(String(productId)) ?? 0 }))
      .join(', ');
    throw new AppError(`No hay stock suficiente de: ${detail}`, 409, 'OUT_OF_STOCK');
  }

  await recordMoves(movements, session);
  return movements;
};

/**
 * Gives an order's stock back to the main store. A product deleted since the
 * order has no stock row anymore and is skipped.
 *
 * @param {Array<{productId, cantidad: number}>} lines
 * @param {{session, motivo: string}} options
 * @returns {Promise<Array<object>>} the `liberacion` movements recorded
 */
const releaseMainStock = async (lines, { session, motivo }) => {
  if (lines.length === 0) return [];
  const store = await getMainStore(session);

  const movements = [];
  for (const { productId, cantidad } of lines) {
    const row = await Inventario.findOneAndUpdate(
      { producto: productId, sucursal: store._id },
      { $inc: { cantidad } },
      { new: true, session }
    ).lean();
    if (row) {
      movements.push({ producto: productId, sucursal: store._id, tipo: 'liberacion', cantidad, saldo: row.cantidad, motivo });
    }
  }

  await recordMoves(movements, session);
  return movements;
};

/**
 * Deletes the stock rows of deleted products at every store. Their
 * movements stay as history.
 */
const removeProducts = async (productIds, session) => {
  await Inventario.deleteMany({ producto: { $in: productIds } }, { session });
};

/** Deletes every stock row, for a catalog replaced as a whole. */
const removeAllProducts = async (session) => {
  await Inventario.deleteMany({}, { session });
};

module.exports = {
  MAIN_STORE_NAME,
  getMainStore,
  setMainStock,
  reserveMainStock,
  releaseMainStock,
  removeProducts,
  removeAllProducts,
};
