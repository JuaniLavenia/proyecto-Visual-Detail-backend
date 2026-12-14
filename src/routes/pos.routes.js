const express = require('express');
const router = express.Router();
const { body, param, query } = require('express-validator');
const { authenticate } = require('../middleware/auth.middleware');
const { isAdmin } = require('../middleware/admin.middleware');
const { authenticateStore, requireSeller, requireAdminSeller } = require('../middleware/store.middleware');
const { requestValidation } = require('../middleware/common.middleware');
const { sessionLimiter } = require('../middleware/rate-limiter');
const pos = require('../controllers/pos.controller');
const { MEDIOS_PAGO } = require('../models/Venta');
const { normalizePhone, PHONE_INVALID_MESSAGE } = require('../validators/pedido.validators');
const { MAX_NAME_LENGTH } = require('../validators/user.validators');
const {
  normalizeAddress,
  isValidShippingCost,
  ADDRESS_INVALID_MESSAGE,
  COSTO_ENVIO_MESSAGE,
} = require('../validators/entrega.validators');

const PIN_PATTERN = /^\d{4,6}$/;
const PIN_MESSAGE = 'El PIN tiene que tener entre 4 y 6 números';
const NOMBRE_MAX = 60;
const SELLER_FIELDS = ['nombre', 'pin', 'sucursales', 'activo'];

// A real JSON string: a number would lose leading zeros
const pinField = () =>
  body('pin')
    .custom((value) => typeof value === 'string' && PIN_PATTERN.test(value))
    .withMessage(PIN_MESSAGE);

const nombreField = () =>
  body('nombre')
    .isString()
    .withMessage('El nombre es requerido')
    .bail()
    .trim()
    .isLength({ min: 1, max: NOMBRE_MAX })
    .withMessage(`El nombre es requerido (máximo ${NOMBRE_MAX} caracteres)`);

const sucursalesField = () =>
  body('sucursales')
    .isArray({ min: 1 })
    .withMessage('Elegí al menos una sucursal')
    .bail()
    .custom((value) => value.every((id) => typeof id === 'string' && /^[a-f\d]{24}$/i.test(id)))
    .withMessage('Sucursal inválida');

const sellerIdParam = () => param('id').isMongoId().withMessage('ID de vendedor inválido');

// ---------- admin: stores and sellers ----------

router.get('/sucursales', authenticate, isAdmin, pos.listStores);

// A real calendar date: 2026-02-30 is refused, not rolled over to March
const isCalendarDate = (value) => {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const date = new Date(`${value}T00:00:00.000Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().slice(0, 10) === value;
};

// Daily summary of a store's sales (defaults: main store, today in Argentina)
router.get(
  '/ventas/resumen',
  authenticate,
  isAdmin,
  [
    query('sucursal')
      .optional()
      .custom((value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value))
      .withMessage('Sucursal inválida'),
    query('fecha')
      .optional()
      .custom(isCalendarDate)
      .withMessage('La fecha tiene que tener el formato AAAA-MM-DD'),
  ],
  requestValidation,
  pos.getDailySummary
);

router.get('/vendedores', authenticate, isAdmin, pos.listSellers);

router.post(
  '/vendedores',
  authenticate,
  isAdmin,
  [nombreField(), pinField(), sucursalesField().optional()],
  requestValidation,
  pos.createSeller
);

router.patch(
  '/vendedores/:id',
  authenticate,
  isAdmin,
  [
    sellerIdParam(),
    body()
      .custom((value) => {
        if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
        const keys = Object.keys(value);
        return keys.length > 0 && keys.every((key) => SELLER_FIELDS.includes(key));
      })
      .withMessage(`Solo se pueden modificar: ${SELLER_FIELDS.join(', ')}`),
    nombreField().optional(),
    pinField().optional(),
    sucursalesField().optional(),
    body('activo')
      .optional()
      .custom((value) => typeof value === 'boolean')
      .withMessage('activo debe ser true o false'),
  ],
  requestValidation,
  pos.updateSeller
);

// ---------- store account: sales mode ----------

router.get('/pos/vendedores', authenticateStore, pos.listStoreSellers);

router.post(
  '/pos/vendedor-activo',
  sessionLimiter,
  authenticateStore,
  [
    body('vendedorId').isMongoId().withMessage('Vendedor inválido'),
    pinField(),
  ],
  requestValidation,
  pos.selectSeller
);

router.get('/pos/sesion', authenticateStore, requireSeller, pos.getSession);

// ---------- store account + active seller: sales ----------

const MAX_SALE_LINES = 100;
const MAX_LINE_QUANTITY = 999;

// A single string: express-validator checks every item of an array, so
// ['efectivo'] would pass isIn alone
const medioPagoField = () =>
  body('medioPago')
    .custom((value) => typeof value === 'string' && MEDIOS_PAGO.includes(value))
    .withMessage(`Medio de pago inválido. Debe ser: ${MEDIOS_PAGO.join(', ')}`);

// Optional manual shipping cost: a real JSON number (a string or array is refused)
const costoEnvioField = () =>
  body('costoEnvio').optional().custom(isValidShippingCost).withMessage(COSTO_ENVIO_MESSAGE);

router.get('/pos/productos', authenticateStore, requireSeller, pos.listCatalog);

router.post(
  '/pos/ventas',
  authenticateStore,
  requireSeller,
  [
    body('lineas')
      .isArray({ min: 1, max: MAX_SALE_LINES })
      .withMessage(`La venta tiene que tener entre 1 y ${MAX_SALE_LINES} productos`),
    body('lineas.*.productId').isMongoId().withMessage('Producto inválido'),
    // A real JSON integer: "2" or 1.5 are refused
    body('lineas.*.cantidad')
      .custom((value) => Number.isInteger(value) && value >= 1 && value <= MAX_LINE_QUANTITY)
      .withMessage(`La cantidad tiene que ser un número entero entre 1 y ${MAX_LINE_QUANTITY}`),
    medioPagoField(),
    // Without client the sale is for consumidor final. A single id only: an
    // array passes isMongoId item by item and Mongoose would cast it to $in
    body('clienteId')
      .optional({ values: 'null' })
      .custom((value) => typeof value === 'string' && /^[a-f\d]{24}$/i.test(value))
      .withMessage('Cliente inválido'),
    // A delivery: only the address is taken from "entrega"; its state is set by the server
    body('entrega')
      .optional({ values: 'null' })
      .custom((value) => value !== null && typeof value === 'object' && normalizeAddress(value.direccion) !== null)
      .withMessage(ADDRESS_INVALID_MESSAGE)
      .bail()
      .customSanitizer((value) => ({ direccion: normalizeAddress(value.direccion) })),
    costoEnvioField(),
  ],
  requestValidation,
  pos.createSale
);

// ---------- store account + active seller: web orders ----------

router.get('/pos/pedidos', authenticateStore, requireSeller, pos.listWebOrders);

// Only the payment method and the optional shipping cost are read: lines,
// prices, status and the delivery address come from the order
router.post(
  '/pos/pedidos/:id/cerrar',
  authenticateStore,
  requireSeller,
  [param('id').isMongoId().withMessage('ID de pedido inválido'), medioPagoField(), costoEnvioField()],
  requestValidation,
  pos.closeWebOrder
);

// ---------- store account + active seller: deliveries ----------

router.get('/pos/envios', authenticateStore, requireSeller, pos.listDeliveries);

router.post(
  '/pos/envios/:ventaId/entregado',
  authenticateStore,
  requireSeller,
  [param('ventaId').isMongoId().withMessage('ID de venta inválido')],
  requestValidation,
  pos.markDelivered
);

// ---------- admin: "Soy yo" and acting as the linked seller ----------

// Always the admin making the call: the user is never read from the body
router.put('/vendedores/:id/soy-yo', authenticate, isAdmin, [sellerIdParam()], requestValidation, pos.linkSellerToMe);

router.delete('/vendedores/:id/soy-yo', authenticate, isAdmin, [sellerIdParam()], requestValidation, pos.unlinkSellerFromMe);

// Same validation, controllers and services as the store routes above; only
// who acts changes: the admin's linked seller, on the main store
const adminSeller = [authenticate, isAdmin, requireAdminSeller];

router.get('/pos-admin/pedidos', ...adminSeller, pos.listWebOrders);

router.post(
  '/pos-admin/pedidos/:id/cerrar',
  ...adminSeller,
  [param('id').isMongoId().withMessage('ID de pedido inválido'), medioPagoField(), costoEnvioField()],
  requestValidation,
  pos.closeWebOrder
);

router.get('/pos-admin/envios', ...adminSeller, pos.listDeliveries);

router.post(
  '/pos-admin/envios/:ventaId/entregado',
  ...adminSeller,
  [param('ventaId').isMongoId().withMessage('ID de venta inválido')],
  requestValidation,
  pos.markDelivered
);

// ---------- store account + active seller: clients ----------

const MAX_CLIENT_SEARCH = 60;

router.get(
  '/pos/clientes',
  authenticateStore,
  requireSeller,
  [query('q').optional().isString().isLength({ max: MAX_CLIENT_SEARCH }).withMessage('Búsqueda demasiado larga')],
  requestValidation,
  pos.searchClients
);

// Role is never read from the body: a client created here is always minorista
router.post(
  '/pos/clientes',
  authenticateStore,
  requireSeller,
  [
    body('name')
      .isString()
      .withMessage('El nombre es obligatorio')
      .bail()
      .trim()
      .isLength({ min: 1, max: MAX_NAME_LENGTH })
      .withMessage(`El nombre es obligatorio (hasta ${MAX_NAME_LENGTH} caracteres)`),
    body('phone')
      .custom((value) => normalizePhone(value) !== null)
      .withMessage(PHONE_INVALID_MESSAGE)
      .bail()
      .customSanitizer(normalizePhone),
    body('email')
      .isString()
      .withMessage('Email inválido')
      .bail()
      .trim()
      .toLowerCase()
      .isEmail()
      .withMessage('Email inválido'),
  ],
  requestValidation,
  pos.createClient
);

router.get(
  '/pos/ventas/:id',
  authenticateStore,
  requireSeller,
  [param('id').isMongoId().withMessage('ID de venta inválido')],
  requestValidation,
  pos.getSale
);

module.exports = router;
