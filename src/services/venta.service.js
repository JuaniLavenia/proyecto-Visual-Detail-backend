const Venta = require('../models/Venta');
const Producto = require('../models/Product');
const Inventario = require('../models/Inventario');
const Counter = require('../models/Counter');
const inventoryService = require('./inventory.service');
const clienteService = require('./pos-cliente.service');
const { unitPriceFor } = require('../utils/unit-price');
const { AppError } = require('../middleware/error.middleware');
const { withTransaction, STOCK_TRANSACTION_RETRY } = require('../utils/with-transaction');

const SALE_COUNTER_ID = 'numeroVenta';

/**
 * Next sale number. Taken outside the sale transaction (a counter written
 * inside it would make every concurrent sale conflict), so a sale that
 * fails afterwards leaves a gap in the numbering, like orders do.
 */
const nextSaleNumber = async () => {
  const counter = await Counter.findOneAndUpdate(
    { _id: SALE_COUNTER_ID },
    { $inc: { seq: 1 } },
    { upsert: true, new: true }
  ).lean();
  return counter.seq;
};

/** One line per product, quantities added up, in first-seen order */
const mergeLines = (lineas) => {
  const byId = new Map();
  for (const { productId, cantidad } of lineas) {
    const key = String(productId);
    byId.set(key, { productId, cantidad: (byId.get(key)?.cantidad ?? 0) + cantidad });
  }
  return [...byId.values()];
};

const ventaService = {
  /**
   * Records a store sale. Prices come from the catalog, never from the
   * request: retail, or wholesale for a mayorista client (same rule as web
   * orders). Without client the sale is for consumidor final. The stock is taken at the store
   * in the same transaction; a line over the stock rejects the whole sale
   * with 409 OUT_OF_STOCK and nothing is saved.
   *
   * @param {{sucursal: object, vendedor: {_id, nombre}, lineas: Array<{productId, cantidad}>, medioPago: string, clienteId?: string}} sale
   */
  async create({ sucursal, vendedor, lineas, medioPago, clienteId }) {
    const cliente = clienteId ? await clienteService.findForSale(clienteId) : null;
    const merged = mergeLines(lineas);
    const productos = await Producto.find(
      { _id: { $in: merged.map(({ productId }) => productId) } },
      'name price precioMayorista capacity'
    ).lean();
    const byId = new Map(productos.map((p) => [String(p._id), p]));
    if (merged.some(({ productId }) => !byId.has(String(productId)))) {
      throw new AppError('Uno o más productos no existen', 400, 'PRODUCT_NOT_FOUND');
    }

    const detalle = merged.map(({ productId, cantidad }) => {
      const producto = byId.get(String(productId));
      const precioUnitario = unitPriceFor(producto, cliente?.role);
      return {
        producto: producto._id,
        nombre: producto.name,
        capacity: producto.capacity,
        precioUnitario,
        cantidad,
        subtotal: precioUnitario * cantidad,
      };
    });
    const total = detalle.reduce((sum, linea) => sum + linea.subtotal, 0);

    const numeroVenta = await nextSaleNumber();

    const venta = await withTransaction(
      Venta,
      async (session) => {
        await inventoryService.sellStock(
          sucursal,
          detalle.map(({ producto, nombre, cantidad }) => ({ productId: producto, nombre, cantidad })),
          { session, motivo: `Venta #${numeroVenta}` }
        );
        const [created] = await Venta.create(
          [
            {
              numeroVenta,
              sucursal: sucursal._id,
              vendedor: vendedor._id,
              vendedorNombre: vendedor.nombre,
              cliente: cliente?._id ?? null,
              clienteNombre: cliente?.name ?? null,
              lineas: detalle,
              total,
              medioPago,
            },
          ],
          { session }
        );
        return created;
      },
      STOCK_TRANSACTION_RETRY
    );
    return venta.toObject();
  },

  /** A sale of this store (another store's sale answers 404) */
  async findForStore(id, sucursalId) {
    const venta = await Venta.findOne({ _id: id, sucursal: sucursalId }).lean();
    if (!venta) throw new AppError('Venta no encontrada', 404, 'VENTA_NOT_FOUND');
    return venta;
  },

  /**
   * Whole catalog for the sales screen with the stock at this store. Search
   * happens in the browser (about 600 products). The wholesale price lets
   * the screen preview a mayorista sale; the server prices it anyway.
   */
  async listCatalog(sucursalId) {
    const [productos, filas] = await Promise.all([
      Producto.find({}, 'name price precioMayorista capacity').sort({ name: 1 }).lean(),
      Inventario.find({ sucursal: sucursalId }, 'producto cantidad').lean(),
    ]);
    const stock = new Map(filas.map((fila) => [String(fila.producto), fila.cantidad]));
    return productos.map(({ _id, name, price, precioMayorista, capacity }) => ({
      _id,
      name,
      price,
      precioMayorista,
      capacity,
      stock: stock.get(String(_id)) ?? 0,
    }));
  },
};

module.exports = ventaService;
