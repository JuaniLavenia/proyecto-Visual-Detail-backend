/**
 * Pedidos Controller
 * Handles HTTP requests for order operations
 * Delegates to PedidoService for business logic
 */

const pedidoService = require('../services/pedido.service');
const { asyncHandler, AppError } = require('../middleware/error.middleware');
const { success } = require('../utils/response-formatter');

const createPedido = asyncHandler(async (req, res, next) => {
  // The owner is always the token user; any `usuario` in the body is ignored
  // The shipping cost is never read: it is agreed later and set at the store
  const { productos, telefono, tipoEntrega, direccion } = req.body;
  const pedido = await pedidoService.createForUser(req.user, {
    productos,
    telefono,
    ...(tipoEntrega && { tipoEntrega }),
    ...(direccion && { direccion }),
  });
  res.status(201).json(success(pedido, 'Pedido creado exitosamente'));
});

const getPedidos = asyncHandler(async (req, res, next) => {
  const requestedUserId = req.params.userId;
  const currentUserId = req.userId?.toString();
  const isAdmin = req.userRole === 'admin';

  if (!isAdmin && currentUserId !== requestedUserId) {
    throw new AppError('Solo podés ver tus propios pedidos', 403, 'FORBIDDEN');
  }

  const pedidos = await pedidoService.findByUser(requestedUserId);
  res.json(success({ pedidos }));
});

const cancelPedido = asyncHandler(async (req, res, next) => {
  // findById throws 404 PEDIDO_NOT_FOUND when the order does not exist
  const pedido = await pedidoService.findById(req.params.id);

  const currentUserId = req.userId?.toString();
  const isAdmin = req.userRole === 'admin';

  // Solo admins o el propietario pueden cancelar
  if (!isAdmin && pedido.usuario.toString() !== currentUserId) {
    throw new AppError('Solo podés cancelar tus propios pedidos', 403, 'FORBIDDEN');
  }

  if (pedido.estado !== 'Pendiente') {
    throw new AppError('No se puede cancelar un pedido que no está pendiente', 400, 'INVALID_STATE');
  }

  // Re-checked inside the transaction that gives the stock back
  const updated = await pedidoService.changeStatus(req.params.id, 'Cancelado', { onlyIfPending: true });
  res.json(success({ pedido: updated }, 'Pedido cancelado'));
});

const modificarEstadoPedido = asyncHandler(async (req, res, next) => {
  const { nuevoEstado } = req.body;
  // findById throws 404 PEDIDO_NOT_FOUND; the route validator restricts nuevoEstado
  const pedido = await pedidoService.findById(req.params.id);

  const currentUserId = req.userId?.toString();
  const isAdmin = req.userRole === 'admin';

  if (!isAdmin && pedido.usuario.toString() !== currentUserId) {
    throw new AppError('Solo podés modificar tus propios pedidos', 403, 'FORBIDDEN');
  }

  // Owners may only cancel a pending order (same rule as /pedido/cancelar);
  // completing or reopening an order is an admin decision.
  if (!isAdmin) {
    if (nuevoEstado !== 'Cancelado') {
      throw new AppError('Solo un administrador puede cambiar el pedido a ese estado', 403, 'FORBIDDEN');
    }
    if (pedido.estado !== 'Pendiente') {
      throw new AppError('No se puede cancelar un pedido que no está pendiente', 400, 'INVALID_STATE');
    }
  }

  const updated = await pedidoService.changeStatus(req.params.id, nuevoEstado, { onlyIfPending: !isAdmin });
  res.json(success({ pedido: updated }, 'Estado actualizado'));
});

// ========== ADMIN CONTROLLERS ==========

/**
 * Get all orders with user data (admin view) - with pagination
 */
const getAllPedidos = asyncHandler(async (req, res, next) => {
  const page = parseInt(req.query.page) || 1;
  const limit = parseInt(req.query.limit) || 10;
  const estado = req.query.estado || null;
  const search = req.query.search || undefined;

  const result = await pedidoService.findAllWithUser({ page, limit, estado, search });
  res.json(success(result));
});

/**
 * Get dashboard statistics (basic)
 */
const getPedidosStats = asyncHandler(async (req, res, next) => {
  const stats = await pedidoService.getStats();
  res.json(success(stats));
});

/**
 * Get full dashboard stats including stock and users
 */
const getFullStats = asyncHandler(async (req, res, next) => {
  const stats = await pedidoService.getFullStats();
  res.json(success(stats));
});

/**
 * Get recent orders for dashboard
 */
const getRecentPedidos = asyncHandler(async (req, res, next) => {
  const limit = parseInt(req.query.limit) || 10;
  const pedidos = await pedidoService.getRecentOrders(limit);
  res.json(success({ pedidos }));
});

/**
 * Update order status (admin only)
 */
const updatePedidoStatus = asyncHandler(async (req, res, next) => {
  // The route validator restricts nuevoEstado to the order statuses
  const { nuevoEstado } = req.body;
  const pedido = await pedidoService.changeStatus(req.params.id, nuevoEstado);
  res.json(success({ pedido }, 'Estado actualizado'));
});

module.exports = {
  createPedido,
  getPedidos,
  cancelPedido,
  modificarEstadoPedido,
  // Admin controllers
  getAllPedidos,
  getPedidosStats,
  getFullStats,
  getRecentPedidos,
  updatePedidoStatus,
};