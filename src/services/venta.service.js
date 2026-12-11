const { Types } = require('mongoose');
const Venta = require('../models/Venta');
const Pedido = require('../models/Order');
const Producto = require('../models/Product');
const Inventario = require('../models/Inventario');
const Counter = require('../models/Counter');
const inventoryService = require('./inventory.service');
const clienteService = require('./pos-cliente.service');
const { unitPriceFor } = require('../utils/unit-price');
const { AppError } = require('../middleware/error.middleware');
const { withTransaction, STOCK_TRANSACTION_RETRY } = require('../utils/with-transaction');

const SALE_COUNTER_ID = 'numeroVenta';

const roundMoney = (value) => Math.round(value * 100) / 100;

// Pending deliveries listed in the sales mode at most (oldest first)
const MAX_DELIVERIES = 100;

const shippingNotApplicable = (message) => new AppError(message, 400, 'SHIPPING_NOT_APPLICABLE');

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

// Web orders listed in the sales mode at most (oldest first)
const MAX_WEB_ORDERS = 100;

const orderNotFound = () => new AppError('Pedido no encontrado', 404, 'PEDIDO_NOT_FOUND');

/**
 * Why a web order cannot be closed at the store, or null when it can. Only
 * a pending order that holds its reservation and has no sale yet qualifies.
 */
const closeRefusal = (pedido) => {
  if (pedido.estado !== 'Pendiente' || pedido.venta) {
    return new AppError('Este pedido ya no está pendiente. Recargá la lista', 409, 'ORDER_NOT_PENDING');
  }
  if (!pedido.stockReservado) {
    return new AppError(
      'Este pedido es anterior a las reservas de stock: cerralo desde el panel de administración',
      409,
      'ORDER_NOT_CLOSABLE'
    );
  }
  return null;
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
   * With `entrega: { direccion }` the sale is a delivery, pending until it is
   * marked delivered; `costoEnvio` (manual, default 0, only for a delivery)
   * is added to the total.
   *
   * @param {{sucursal: object, vendedor: {_id, nombre}, lineas: Array<{productId, cantidad}>, medioPago: string, clienteId?: string, entrega?: {direccion: object}, costoEnvio?: number}} sale
   */
  async create({ sucursal, vendedor, lineas, medioPago, clienteId, entrega, costoEnvio }) {
    // Before taking a number or any stock
    if (!entrega && costoEnvio > 0) {
      throw shippingNotApplicable('El costo de envío solo aplica a una venta para enviar');
    }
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
    const shipping = entrega ? roundMoney(costoEnvio ?? 0) : 0;
    const total = roundMoney(detalle.reduce((sum, linea) => sum + linea.subtotal, 0) + shipping);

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
              costoEnvio: shipping,
              entrega: entrega ? { direccion: entrega.direccion, estado: 'pendiente' } : null,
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

  /**
   * Pending web orders to hand over at the store, oldest first. Web orders
   * reserve stock at the main store, so only the main store sees them.
   * Orders from before reservations are left to the admin.
   *
   * @param {object} sucursal - the account's Sucursal document
   */
  async listWebOrders(sucursal) {
    if (sucursal.principal !== true) return [];
    const pedidos = await Pedido.find({ estado: 'Pendiente', stockReservado: true })
      .select('numeroPedido usuario telefono productos total createdAt tipoEntrega direccionEnvio')
      .populate('usuario', 'name')
      .sort({ _id: 1 })
      .limit(MAX_WEB_ORDERS)
      .lean();
    return pedidos.map((pedido) => ({
      _id: pedido._id,
      numeroPedido: pedido.numeroPedido,
      fecha: pedido.createdAt,
      clienteNombre: pedido.usuario?.name ?? null,
      telefono: pedido.telefono ?? null,
      productos: pedido.productos.map(({ nombre, cantidad, precio }) => ({ nombre, cantidad, precio })),
      total: pedido.total,
      // Orders from before deliveries have no type: they are pickups
      tipoEntrega: pedido.tipoEntrega ?? 'retiro',
      direccionEnvio: pedido.direccionEnvio ?? null,
    }));
  },

  /**
   * Closes a pending web order at the store: the order becomes Completado
   * and a sale linked by `pedidoOrigen` records the payment, in one
   * transaction. The sale keeps the order's prices and CONSUMES its
   * reservation: no stock moves, it was taken when the order was placed.
   * The guarded update makes a concurrent close or cancel lose with 409
   * ORDER_CHANGED, so a reservation is consumed exactly once.
   *
   * An envio order becomes a sale with a pending delivery at the order's
   * address; `costoEnvio` (manual, default 0) is stored on the order and
   * added to the sale total. A retiro order takes no shipping cost.
   *
   * @param {{sucursal: object, vendedor: {_id, nombre}, pedidoId: string, medioPago: string, costoEnvio?: number}} close
   */
  async closeWebOrder({ sucursal, vendedor, pedidoId, medioPago, costoEnvio }) {
    if (sucursal.principal !== true) throw orderNotFound();

    // Checked before taking a sale number, so a refused close leaves no gap
    const pedido = await Pedido.findById(pedidoId).populate('usuario', 'name').lean();
    if (!pedido) throw orderNotFound();
    const refusal = closeRefusal(pedido);
    if (refusal) throw refusal;

    const isDelivery = pedido.tipoEntrega === 'envio';
    if (!isDelivery && costoEnvio > 0) {
      throw shippingNotApplicable('Este pedido es para retirar: no lleva costo de envío');
    }
    const shipping = isDelivery ? roundMoney(costoEnvio ?? 0) : 0;

    const lineas = pedido.productos.map(({ producto, nombre, precio, cantidad }) => ({
      producto,
      nombre,
      precioUnitario: precio,
      cantidad,
      subtotal: precio * cantidad,
    }));
    const numeroVenta = await nextSaleNumber();

    const venta = await withTransaction(
      Venta,
      async (session) => {
        const ventaId = new Types.ObjectId();
        const closed = await Pedido.findOneAndUpdate(
          { _id: pedido._id, estado: 'Pendiente', stockReservado: true, venta: null },
          { $set: { estado: 'Completado', venta: ventaId, costoEnvio: shipping } },
          { new: true, session }
        ).lean();
        if (!closed) {
          throw new AppError('El pedido cambió mientras se cerraba. Recargá la lista', 409, 'ORDER_CHANGED');
        }
        const [created] = await Venta.create(
          [
            {
              _id: ventaId,
              numeroVenta,
              sucursal: sucursal._id,
              vendedor: vendedor._id,
              vendedorNombre: vendedor.nombre,
              cliente: pedido.usuario?._id ?? null,
              clienteNombre: pedido.usuario?.name ?? null,
              lineas,
              total: roundMoney(pedido.total + shipping),
              costoEnvio: shipping,
              entrega: isDelivery ? { direccion: pedido.direccionEnvio, estado: 'pendiente' } : null,
              medioPago,
              pedidoOrigen: pedido._id,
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

  /**
   * Sales to deliver that are still pending, for both origins (counter and
   * web orders closed at the store), oldest first. The phone comes from the
   * web order or the client's profile, so the driver can call.
   *
   * @param {object} sucursal - the account's Sucursal document
   */
  async listDeliveries(sucursal) {
    const ventas = await Venta.find({ sucursal: sucursal._id, 'entrega.estado': 'pendiente' })
      .select('numeroVenta createdAt clienteNombre cliente pedidoOrigen lineas costoEnvio total medioPago entrega')
      .populate('pedidoOrigen', 'numeroPedido telefono')
      .populate('cliente', 'phone')
      .sort({ createdAt: 1 })
      .limit(MAX_DELIVERIES)
      .lean();
    return ventas.map((venta) => ({
      _id: venta._id,
      numeroVenta: venta.numeroVenta,
      fecha: venta.createdAt,
      origen: venta.pedidoOrigen ? 'web' : 'local',
      numeroPedido: venta.pedidoOrigen?.numeroPedido ?? null,
      clienteNombre: venta.clienteNombre ?? null,
      telefono: venta.pedidoOrigen?.telefono ?? venta.cliente?.phone ?? null,
      direccion: venta.entrega.direccion,
      productos: venta.lineas.map(({ nombre, cantidad }) => ({ nombre, cantidad })),
      costoEnvio: venta.costoEnvio ?? 0,
      total: venta.total,
      medioPago: venta.medioPago,
    }));
  },

  /**
   * Marks a pending delivery as delivered, once: the guarded update only
   * matches a still-pending delivery of this store, so parallel calls make
   * one winner and the others answer 409 DELIVERY_ALREADY_DONE. Another
   * store's sale, an unknown one or a sale that is no delivery answer 404.
   *
   * @param {{sucursal: object, vendedor: {_id, nombre}, ventaId: string}} delivery
   */
  async markDelivered({ sucursal, vendedor, ventaId }) {
    const updated = await Venta.findOneAndUpdate(
      { _id: ventaId, sucursal: sucursal._id, 'entrega.estado': 'pendiente' },
      {
        $set: {
          'entrega.estado': 'entregado',
          'entrega.entregadoEn': new Date(),
          'entrega.entregadoPor': vendedor.nombre,
        },
      },
      { new: true }
    ).lean();
    if (updated) return updated;

    const venta = await Venta.findOne({ _id: ventaId, sucursal: sucursal._id }).select('entrega').lean();
    if (!venta?.entrega) throw new AppError('Envío no encontrado', 404, 'DELIVERY_NOT_FOUND');
    throw new AppError('Este envío ya se marcó como entregado', 409, 'DELIVERY_ALREADY_DONE');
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
