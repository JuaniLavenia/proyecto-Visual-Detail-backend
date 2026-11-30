const express = require("express");
const router = express.Router();
const multer = require("multer");
const {
  postProduct,
  getProducts,
  getProductById,
  getStats,
  updateProduct,
  deleteProduct,
  bulkUploadProducts,
  exportProducts,
  downloadImportTemplate,
} = require("../controllers/product.controller");
const { body, param } = require("express-validator");
const { requestValidation } = require("../middleware/common.middleware");
const { listProductsQueryValidation } = require("../validators/product.validators");
const { authenticate, optionalAuth } = require("../middleware/auth.middleware");
const { isAdmin } = require("../middleware/admin.middleware");

// Must match the maxLength of the admin product forms
const DESCRIPTION_MAX_LENGTH = 1000;
const descriptionValidation = body("description")
  .optional()
  .isString()
  .isLength({ max: DESCRIPTION_MAX_LENGTH })
  .withMessage(`La descripción no puede superar los ${DESCRIPTION_MAX_LENGTH} caracteres`);

// Bulk upload is a single Excel/CSV file held in memory: cap its size
const uploadExcel = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 5 * 1024 * 1024, files: 1 },
});

// ========== RUTAS PÚBLICAS ==========
// IMPORTANTE: rutas específicas ANTES de rutas con :id para evitar conflictos

// GET /productos - listar productos con paginación (público)
// optionalAuth: precioMayorista solo se incluye para mayoristas y admins
router.get(
  "/productos",
  optionalAuth,
  listProductsQueryValidation,
  requestValidation,
  getProducts
);

// ========== RUTAS ADMIN (específicas, antes de /:id) ==========

// GET /productos/stats - estadísticas (admin)
router.get(
  "/productos/stats",
  authenticate,
  isAdmin,
  getStats
);

// GET /productos/export - exportar a XLSX (admin)
router.get(
  "/productos/export",
  authenticate,
  isAdmin,
  exportProducts
);

// GET /productos/template - plantilla vacía para la carga masiva (admin)
router.get(
  "/productos/template",
  authenticate,
  isAdmin,
  downloadImportTemplate
);

// POST /productos/bulk-upload - carga masiva desde Excel (admin)
router.post(
  "/productos/bulk-upload",
  authenticate,
  isAdmin,
  uploadExcel.single("file"),
  [
    // multer.single("file") pone el archivo en req.file, no en req.body.file
    // - body("file") validaba el campo equivocado y rechazaba SIEMPRE,
    // incluso con un archivo adjunto valido.
    body("file").custom((_, { req }) => {
      if (!req.file) {
        throw new Error("Archivo es requerido");
      }
      return true;
    }),
  ],
  requestValidation,
  bulkUploadProducts
);

// POST /productos - crear producto (admin)
router.post(
  "/productos",
  authenticate,
  isAdmin,
  [
    body("name").optional().trim().notEmpty().withMessage("El nombre no puede estar vacío"),
    body("price").optional().isFloat({ min: 0 }).withMessage("El precio debe ser un número positivo"),
    body("stock").optional().isInt({ min: 0 }).withMessage("El stock debe ser un número entero"),
    descriptionValidation,
  ],
  requestValidation,
  postProduct
);

// ========== RUTAS CON PARÁMETRO :id (al final) ==========

// GET /productos/:id - detalle de producto (público)
router.get(
  "/productos/:id",
  optionalAuth,
  [
    param("id").isMongoId().withMessage("ID de producto inválido"),
  ],
  requestValidation,
  getProductById
);

// PUT /productos/:id - actualizar producto (admin)
router.put(
  "/productos/:id",
  authenticate,
  isAdmin,
  [
    param("id").isMongoId().withMessage("ID de producto inválido"),
    body("name").optional().trim().notEmpty().withMessage("El nombre no puede estar vacío"),
    body("price").optional().isFloat({ min: 0 }).withMessage("El precio debe ser un número positivo"),
    body("stock").optional().isInt({ min: 0 }).withMessage("El stock debe ser un número entero"),
    descriptionValidation,
  ],
  requestValidation,
  updateProduct
);

// DELETE /productos/:id - eliminar producto (admin)
router.delete(
  "/productos/:id",
  authenticate,
  isAdmin,
  [
    param("id").isMongoId().withMessage("ID de producto inválido"),
  ],
  requestValidation,
  deleteProduct
);

module.exports = router;