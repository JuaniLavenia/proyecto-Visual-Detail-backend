/**
 * Pedido Service
 * Handles order CRUD operations
 */

const Pedido = require('../models/Order');
const User = require('../models/User');
const Producto = require('../models/Product');
const CartItem = require('../models/Cart');
const { sanitizeFindQuery } = require('../utils/query-sanitizer');
const { AppError } = require('../middleware/error.middleware');
const { escapeRegex } = require('./product-query');
const { buildUserFilter } = require('./user.service');
const { normalizePhone, MAX_PRODUCT_QUANTITY } = require('../validators/pedido.validators');
const { normalizeAddress, sameAddress } = require('../validators/entrega.validators');
const { ensureOrderCounter } = require('./order-counter');
const { withTransaction, STOCK_TRANSACTION_RETRY } = require('../utils/with-transaction');
const inventoryService = require('./inventory.service');

const ESTADOS = ['Pendiente', 'Completado', 'Cancelado'];

// Retry policy shared with store sales (see utils/with-transaction)
const ORDER_TRANSACTION_RETRY = STOCK_TRANSACTION_RETRY;

const orderLabel = (pedido) => `Pedido #${pedido.numeroPedido}`;

// The stock an order holds; legacy lines without a product reference hold none
const stockLines = (pedido) =>
  pedido.productos
    .filter((line) => line.producto)
    .map((line) => ({ productId: line.producto, nombre: line.nombre, cantidad: line.cantidad }));

const isOrderNumberTaken = (err) => err?.code === 11000 && Boolean(err.keyPattern?.numeroPedido);
const PHONE_LIKE = /^\+?\d+$/;

/**
 * Build the admin orders list filter. `search` matches the order number
 * (exact, when numeric), the phone snapshot (escaped regex; phone-like
 * input is compacted like the stored value) and the orders of `userIds`
 * (users whose email/name matched the same search).
 *
 * The result must NOT go through sanitizeFindQuery: it strips "$" from
 * string values, which would corrupt an escaped "\$" into a dangling "\".
 * Keys are fixed here and every value is checked.
 */
const buildPedidoFilter = ({ estado, search, userIds = [] } = {}) => {
  const filter = {};
  if (typeof estado === 'string' && ESTADOS.includes(estado)) {
    filter.estado = estado;
  }

  const term = typeof search === 'string' ? search.trim() : '';
  if (!term) return filter;

  const or = [];
  if (/^\d+$/.test(term) && Number.isSafeInteger(Number(term))) {
    or.push({ numeroPedido: Number(term) });
  }
  const compact = term.replace(/[\s()-]/g, '');
  const phoneTerm = PHONE_LIKE.test(compact) ? compact : term;
  or.push({ telefono: { $regex: escapeRegex(phoneTerm), $options: 'i' } });
  if (Array.isArray(userIds) && userIds.length > 0) {
    or.push({ usuario: { $in: userIds } });
  }
  filter.$or = or;
  return filter;
};

/**
 * Admin view of a lean order: always carries `telefono` (null for legacy
 * orders) and `fecha` = createdAt, or the ObjectId creation time for
 * orders created before timestamps existed.
 */
const toAdminOrder = (order) => {
  const idDate = typeof order._id?.getTimestamp === 'function' ? order._id.getTimestamp() : null;
  return {
    ...order,
    telefono: order.telefono ?? null,
    fecha: order.createdAt ?? idDate,
  };
};

const { unitPriceFor } = require('../utils/unit-price');

const roundMoney = (value) => Math.round(value * 100) / 100;

/**
 * Build the stored order lines from validated `{ productId, cantidad }`
 * lines. Duplicates are merged; name and price always come from the
 * database, so the client cannot set them.
 */
const priceOrderLines = async (productos, role) => {
  const quantities = new Map();
  for (const { productId, cantidad } of productos) {
    const id = String(productId);
    const merged = (quantities.get(id) || 0) + cantidad;
    if (merged > MAX_PRODUCT_QUANTITY) {
      throw new AppError(
        `La cantidad de un producto no puede superar ${MAX_PRODUCT_QUANTITY}`,
        400,
        'VALIDATION_ERROR'
      );
    }
    quantities.set(id, merged);
  }

  const ids = [...quantities.keys()];
  const products = await Producto.find({ _id: { $in: ids } })
    .select('name price precioMayorista')
    .lean();
  const byId = new Map(products.map((p) => [String(p._id), p]));
  if (ids.some((id) => !byId.has(id))) {
    throw new AppError('Uno o más productos no existen', 400, 'PRODUCT_NOT_FOUND');
  }

  const lines = ids.map((id) => {
    const product = byId.get(id);
    return {
      producto: product._id,
      nombre: product.name,
      cantidad: quantities.get(id),
      precio: unitPriceFor(product, role),
    };
  });
  const total = roundMoney(lines.reduce((sum, line) => sum + line.precio * line.cantidad, 0));
  return { lines, total };
};

class PedidoService {
  /**
   * Get pedido by ID
   */
  async findById(id) {
    const pedido = await Pedido.findById(id);
    if (!pedido) {
      throw new AppError('Pedido no encontrado', 404, 'PEDIDO_NOT_FOUND');
    }
    return pedido;
  }

  /**
   * Create pedido. With `afterSave(pedido, session)` the save and that step
   * run in one transaction, so a failing step leaves no order behind.
   */
  async create(pedidoData, { afterSave } = {}) {
    const sanitizedData = sanitizeObject(pedidoData);
    const save = () => {
      if (!afterSave) return new Pedido(sanitizedData).save();
      // A fresh document per attempt, so a write conflict (two orders taking
      // the same product's stock at once) can safely run it again
      return withTransaction(Pedido, async (session) => {
        const pedido = await new Pedido(sanitizedData).save({ session });
        await afterSave(pedido, session);
        return pedido;
      }, ORDER_TRANSACTION_RETRY);
    };
    try {
      return await save();
    } catch (err) {
      if (!isOrderNumberTaken(err) || sanitizedData.numeroPedido) throw err;
      // The counter fell behind the stored orders (e.g. an instance still on
      // the old numbering during a deploy): re-seed it and retry once. A
      // duplicate key aborts the transaction, so the retry opens a new one.
      await ensureOrderCounter();
      return await save();
    }
  }

  /**
   * Create an order for the authenticated user. `telefono` must already be
   * validated and normalized; when given it also becomes the profile phone,
   * otherwise the stored profile phone is used. One of them is required.
   *
   * `tipoEntrega` is "retiro" (default) or "envio". A delivery needs an
   * address, handled like the phone: `direccion` (already validated and
   * normalized) also becomes the profile address, otherwise the stored one is
   * used, and one of them is required (400 ADDRESS_REQUIRED). It is
   * snapshotted on the order. A pickup ignores any address. The shipping cost
   * is agreed later, so the order starts at 0.
   */
  async createForUser(user, { productos = [], telefono, tipoEntrega = 'retiro', direccion } = {}) {
    // A stored phone may predate normalization (e.g. "3814159688"); one
    // that cannot be normalized counts as missing so the client asks again
    const phone = telefono || (user.phone ? normalizePhone(user.phone) : null);
    if (!phone) {
      throw new AppError(
        'Necesitamos un teléfono de contacto para crear el pedido',
        400,
        'PHONE_REQUIRED'
      );
    }

    // A stored address that is incomplete counts as missing, like a bad phone
    const storedAddress = normalizeAddress(user.direccion);
    const address = tipoEntrega === 'envio' ? direccion || storedAddress : null;
    if (tipoEntrega === 'envio' && !address) {
      throw new AppError('Necesitamos una dirección para el envío', 400, 'ADDRESS_REQUIRED');
    }

    // Priced before the profile update, so a rejected order changes nothing
    const { lines, total } = await priceOrderLines(productos, user.role);

    // Profile first: if it fails, no order is created (a client retry
    // would otherwise duplicate the order)
    const profileUpdate = {
      ...(phone !== user.phone && { phone }),
      ...(address && !sameAddress(address, storedAddress) && { direccion: address }),
    };
    if (Object.keys(profileUpdate).length > 0) {
      await User.updateOne({ _id: user._id }, { $set: profileUpdate });
    }

    // The order reserves its stock and the ordered products leave the cart
    // in the same transaction: without enough stock nothing is kept
    return this.create(
      {
        usuario: user._id,
        telefono: phone,
        productos: lines,
        total,
        stockReservado: true,
        tipoEntrega,
        ...(address && { direccionEnvio: address }),
      },
      {
        afterSave: async (pedido, session) => {
          await inventoryService.reserveMainStock(stockLines(pedido), {
            session,
            motivo: orderLabel(pedido),
          });
          await CartItem.updateOne({ userId: user._id }, { $set: { products: [] } }, { session });
        },
      }
    );
  }

  /**
   * Changes an order's status and moves its stock with it, in one
   * transaction: Pendiente and Completado hold the stock, Cancelado gives
   * it back, and reopening a cancelled order reserves it again (409
   * OUT_OF_STOCK when it no longer fits). An order from before reservations
   * (stockReservado false) never gives back stock it did not take. An order
   * closed at the store (`venta` set) refuses any change with 409
   * ORDER_CLOSED_AT_STORE.
   *
   * @param {string} id
   * @param {'Pendiente'|'Completado'|'Cancelado'} nuevoEstado
   * @param {{onlyIfPending?: boolean}} options - refuse unless the order is
   *   still Pendiente when the transaction reads it (owner cancellations)
   */
  async changeStatus(id, nuevoEstado, { onlyIfPending = false } = {}) {
    return withTransaction(Pedido, async (session) => {
      const pedido = await Pedido.findById(id, null, { session }).lean();
      if (!pedido) {
        throw new AppError('Pedido no encontrado', 404, 'PEDIDO_NOT_FOUND');
      }
      // Closed at the store: its stock and status belong to that sale now
      if (pedido.venta) {
        throw new AppError(
          'Este pedido se cerró en el local con una venta y ya no se puede cambiar',
          409,
          'ORDER_CLOSED_AT_STORE'
        );
      }
      if (onlyIfPending && pedido.estado !== 'Pendiente') {
        throw new AppError('No se puede cancelar un pedido que no está pendiente', 400, 'INVALID_STATE');
      }

      const holdsStock = nuevoEstado !== 'Cancelado';
      let stockReservado = Boolean(pedido.stockReservado);
      if (stockReservado && !holdsStock) {
        await inventoryService.releaseMainStock(stockLines(pedido), {
          session,
          motivo: `${orderLabel(pedido)} cancelado`,
        });
        stockReservado = false;
      } else if (!stockReservado && holdsStock && pedido.estado === 'Cancelado') {
        await inventoryService.reserveMainStock(stockLines(pedido), {
          session,
          motivo: `${orderLabel(pedido)} reabierto`,
        });
        stockReservado = true;
      }

      // Guarded by the status read above: a concurrent change makes it miss
      const updated = await Pedido.findOneAndUpdate(
        { _id: pedido._id, estado: pedido.estado },
        { $set: { estado: nuevoEstado, stockReservado } },
        { new: true, runValidators: true, session }
      );
      if (!updated) {
        throw new AppError('El pedido cambió mientras se actualizaba. Recargá e intentá de nuevo', 409, 'ORDER_CHANGED');
      }
      return updated;
      // Everything is read again per attempt: a write conflict re-evaluates
      // the transition against the winner's result
    }, ORDER_TRANSACTION_RETRY);
  }

  /**
   * Get pedidos by user
   */
  async findByUser(userId) {
    const query = { usuario: userId };
    const sanitizedQuery = sanitizeFindQuery(query);
    return await Pedido.find(sanitizedQuery).sort({ _id: -1 });
  }

  /**
   * Get all pedidos (admin view) with all data and pagination
   */
  async findAllWithUser({ page = 1, limit = 10, estado = null, search } = {}) {
    const term = typeof search === 'string' ? search.trim() : '';
    // Users whose email or name match, so their orders match too
    const userIds = term
      ? (await User.find(buildUserFilter({ search: term })).select('_id').lean()).map((u) => u._id)
      : [];
    const filter = buildPedidoFilter({ estado, search: term, userIds });
    const skip = (page - 1) * limit;

    const [pedidos, total] = await Promise.all([
      Pedido.find(filter)
        .populate('usuario', 'email role name phone')
        // _id is time-ordered, so this also sorts legacy orders without createdAt
        .sort({ _id: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      Pedido.countDocuments(filter)
    ]);

    return {
      pedidos: pedidos.map(toAdminOrder),
      total,
      page,
      limit,
      totalPages: Math.ceil(total / limit)
    };
  }

  /**
   * Get orders statistics for dashboard
   */
  async getStats() {
    const total = await Pedido.countDocuments();
    const pendientes = await Pedido.countDocuments({ estado: 'Pendiente' });
    const completados = await Pedido.countDocuments({ estado: 'Completado' });
    const cancelados = await Pedido.countDocuments({ estado: 'Cancelado' });

    // Revenue of completed orders; legacy orders without total count as 0
    const [revenueRow] = await Pedido.aggregate([
      { $match: { estado: 'Completado' } },
      { $group: { _id: null, total: { $sum: { $ifNull: ['$total', 0] } } } },
    ]);
    const revenue = roundMoney(revenueRow?.total ?? 0);

    return {
      total,
      pendientes,
      completados,
      cancelados,
      revenue
    };
  }

  /**
   * Get full dashboard stats including stock and users
   */
  async getFullStats() {
    const pedidoStats = await this.getStats();
    
    // Get Product model for stock stats
    const Product = require('../models/Product');
    const totalProductos = await Product.countDocuments();
    const productosSinStock = await Product.countDocuments({ stock: 0 });
    const productosBajoStock = await Product.countDocuments({ stock: { $gt: 0, $lte: 5 } });
    
    // Get User model for user stats
    const User = require('../models/User');
    const totalUsuarios = await User.countDocuments();

    return {
      pedidos: {
        total: pedidoStats.total,
        pendientes: pedidoStats.pendientes,
        completados: pedidoStats.completados,
        cancelados: pedidoStats.cancelados
      },
      ventas: {
        total: pedidoStats.revenue,
        // Note: more detailed time-based stats could be added later
      },
      stock: {
        total: totalProductos,
        productosSinStock,
        productosBajoStock
      },
      usuarios: {
        total: totalUsuarios
      }
    };
  }

  /**
   * Get recent orders for dashboard
   */
  async getRecentOrders(limit = 10) {
    return await Pedido.find()
      .populate('usuario', 'email role')
      .sort({ _id: -1 })
      .limit(limit);
  }
}

// Helper function at module level
const sanitizeObject = (obj) => {
  if (obj === null || obj === undefined) return obj;
  if (Array.isArray(obj)) return obj.map(item => sanitizeObject(item));
  if (typeof obj !== 'object') return obj;
  // Only walk plain objects: ObjectId, Date, etc. must keep their type
  if (Object.getPrototypeOf(obj) !== Object.prototype) return obj;

  const sanitized = {};
  for (const key in obj) {
    if (key.startsWith('$')) continue;
    sanitized[key] = sanitizeObject(obj[key]);
  }
  return sanitized;
};

const pedidoService = new PedidoService();
pedidoService.buildPedidoFilter = buildPedidoFilter;
pedidoService.toAdminOrder = toAdminOrder;

module.exports = pedidoService;