/**
 * Sales-mode middleware.
 *
 * authenticateStore: only a store account (role "sucursal") of an active
 * store gets through; it attaches req.sucursal.
 * requireSeller: after authenticateStore, requires the active seller token
 * (X-Seller-Token, see vendedor.service selectSeller) and attaches req.vendedor.
 *
 * Seller problems answer 403, never 401: the frontend answers a 401 by
 * refreshing the session and logging out when that fails, and a missing or
 * expired seller must only ask for the PIN again.
 */

const Sucursal = require('../models/Sucursal');
const { AppError } = require('./error.middleware');
const { STORE_ROLE, resolveUser } = require('./auth.middleware');
const vendedorService = require('../services/vendedor.service');

const SELLER_HEADER = 'x-seller-token';

const authenticateStore = (req, res, next) =>
  resolveUser(req, async (err) => {
    if (err) return next(err);
    try {
      if (req.user.role !== STORE_ROLE) {
        throw new AppError('Solo una cuenta de sucursal puede usar el modo venta', 403, 'STORE_ACCOUNT_REQUIRED');
      }
      const sucursal = req.user.sucursal ? await Sucursal.findById(req.user.sucursal).lean() : null;
      if (!sucursal || sucursal.activa === false) {
        throw new AppError('La sucursal de esta cuenta no está activa', 403, 'STORE_INACTIVE');
      }
      req.sucursal = sucursal;
      return next();
    } catch (error) {
      return next(error);
    }
  });

const sellerRequired = () =>
  new AppError('Elegí quién atiende e ingresá su PIN', 403, 'SELLER_REQUIRED');

const requireSeller = async (req, res, next) => {
  try {
    const claims = vendedorService.verifySellerToken(req.get(SELLER_HEADER), {
      userId: req.user._id,
      sucursalId: req.sucursal._id,
    });
    if (!claims) throw sellerRequired();

    // Deactivated or moved to another store after selecting: ask again
    const vendedor = await vendedorService.findActiveForStore(claims.vid, req.sucursal._id);
    if (!vendedor) throw sellerRequired();

    req.vendedor = { _id: vendedor._id, nombre: vendedor.nombre };
    return next();
  } catch (error) {
    return next(error);
  }
};

/**
 * After authenticate + isAdmin: the admin acts as the active seller linked
 * to their user ("Soy yo"), on the main store, where web orders reserve
 * stock. No PIN: the admin already logged in with a password. 403 (never
 * 401) when no seller is linked, so the admin session is kept.
 */
const requireAdminSeller = async (req, res, next) => {
  try {
    const vendedor = await vendedorService.findLinkedActive(req.user._id);
    if (!vendedor) {
      throw new AppError(
        'Elegí qué vendedor sos en Vendedores para cerrar pedidos y marcar entregas',
        403,
        'ADMIN_SELLER_REQUIRED'
      );
    }
    const sucursal = await Sucursal.findOne({ principal: true }).lean();
    if (!sucursal || sucursal.activa === false) {
      throw new AppError('La sucursal principal no está activa', 403, 'STORE_INACTIVE');
    }
    req.vendedor = { _id: vendedor._id, nombre: vendedor.nombre };
    req.sucursal = sucursal;
    return next();
  } catch (error) {
    return next(error);
  }
};

module.exports = { SELLER_HEADER, authenticateStore, requireSeller, requireAdminSeller };
