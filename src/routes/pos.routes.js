const express = require('express');
const router = express.Router();
const { body, param } = require('express-validator');
const { authenticate } = require('../middleware/auth.middleware');
const { isAdmin } = require('../middleware/admin.middleware');
const { authenticateStore, requireSeller } = require('../middleware/store.middleware');
const { requestValidation } = require('../middleware/common.middleware');
const { sessionLimiter } = require('../middleware/rate-limiter');
const pos = require('../controllers/pos.controller');
const { MEDIOS_PAGO } = require('../models/Venta');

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
    body('medioPago')
      .isIn(MEDIOS_PAGO)
      .withMessage(`Medio de pago inválido. Debe ser: ${MEDIOS_PAGO.join(', ')}`),
  ],
  requestValidation,
  pos.createSale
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
