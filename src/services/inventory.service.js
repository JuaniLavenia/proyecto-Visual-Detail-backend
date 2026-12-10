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
  removeProducts,
  removeAllProducts,
};
