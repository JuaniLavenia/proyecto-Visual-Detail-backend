const { asyncHandler } = require('../middleware/error.middleware');
const { success } = require('../utils/response-formatter');
const vendedorService = require('../services/vendedor.service');
const ventaService = require('../services/venta.service');

// ---------- admin ----------

const listStores = asyncHandler(async (req, res) => {
  res.json(success(await vendedorService.listStores()));
});

const listSellers = asyncHandler(async (req, res) => {
  res.json(success(await vendedorService.listForAdmin()));
});

const createSeller = asyncHandler(async (req, res) => {
  const { nombre, pin, sucursales } = req.body;
  const vendedor = await vendedorService.create({ nombre, pin, ...(sucursales !== undefined && { sucursales }) });
  res.status(201).json(success(vendedor, 'Vendedor creado'));
});

const updateSeller = asyncHandler(async (req, res) => {
  const vendedor = await vendedorService.update(req.params.id, req.body);
  res.json(success(vendedor, 'Vendedor actualizado'));
});

// ---------- store account (sales mode) ----------

const listStoreSellers = asyncHandler(async (req, res) => {
  res.json(success(await vendedorService.listForStore(req.sucursal._id)));
});

const selectSeller = asyncHandler(async (req, res) => {
  const session = await vendedorService.selectSeller({
    sucursalId: req.sucursal._id,
    userId: req.user._id,
    vendedorId: req.body.vendedorId,
    pin: req.body.pin,
  });
  res.json(success(session));
});

const getSession = (req, res) => {
  res.json(
    success({
      sucursal: { _id: req.sucursal._id, nombre: req.sucursal.nombre },
      vendedor: req.vendedor,
    })
  );
};

// ---------- sales (store account + active seller) ----------

const listCatalog = asyncHandler(async (req, res) => {
  res.json(success(await ventaService.listCatalog(req.sucursal._id)));
});

const createSale = asyncHandler(async (req, res) => {
  const venta = await ventaService.create({
    sucursal: req.sucursal,
    vendedor: req.vendedor,
    // Only product and quantity: prices always come from the catalog
    lineas: req.body.lineas.map(({ productId, cantidad }) => ({ productId, cantidad })),
    medioPago: req.body.medioPago,
  });
  res.status(201).json(success(venta, 'Venta registrada'));
});

const getSale = asyncHandler(async (req, res) => {
  res.json(success(await ventaService.findForStore(req.params.id, req.sucursal._id)));
});

module.exports = {
  listCatalog,
  createSale,
  getSale,
  listStores,
  listSellers,
  createSeller,
  updateSeller,
  listStoreSellers,
  selectSeller,
  getSession,
};
