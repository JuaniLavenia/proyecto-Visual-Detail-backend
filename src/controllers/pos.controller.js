const { asyncHandler } = require('../middleware/error.middleware');
const { success } = require('../utils/response-formatter');
const vendedorService = require('../services/vendedor.service');
const ventaService = require('../services/venta.service');
const clienteService = require('../services/pos-cliente.service');
const resumenVentasService = require('../services/resumen-ventas.service');

// ---------- admin ----------

const listStores = asyncHandler(async (req, res) => {
  res.json(success(await vendedorService.listStores()));
});

const getDailySummary = asyncHandler(async (req, res) => {
  const { sucursal: sucursalId, fecha } = req.query;
  res.json(success(await resumenVentasService.daily({ sucursalId, fecha })));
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

const linkSellerToMe = asyncHandler(async (req, res) => {
  const vendedor = await vendedorService.linkToUser(req.params.id, req.user._id);
  res.json(success(vendedor, `Ahora sos ${vendedor.nombre} en el admin`));
});

const unlinkSellerFromMe = asyncHandler(async (req, res) => {
  const vendedor = await vendedorService.unlinkFromUser(req.params.id, req.user._id);
  res.json(success(vendedor, 'Vendedor desvinculado'));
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
    ...(req.body.clienteId && { clienteId: req.body.clienteId }),
    ...(req.body.entrega && { entrega: req.body.entrega }),
    ...(req.body.costoEnvio !== undefined && { costoEnvio: req.body.costoEnvio }),
  });
  res.status(201).json(success(venta, 'Venta registrada'));
});

const getSale = asyncHandler(async (req, res) => {
  res.json(success(await ventaService.findForStore(req.params.id, req.sucursal._id)));
});

// ---------- web orders (store account + active seller) ----------

const listWebOrders = asyncHandler(async (req, res) => {
  res.json(success(await ventaService.listWebOrders(req.sucursal)));
});

const closeWebOrder = asyncHandler(async (req, res) => {
  const venta = await ventaService.closeWebOrder({
    sucursal: req.sucursal,
    vendedor: req.vendedor,
    pedidoId: req.params.id,
    medioPago: req.body.medioPago,
    ...(req.body.costoEnvio !== undefined && { costoEnvio: req.body.costoEnvio }),
  });
  res.status(201).json(success(venta, 'Pedido cerrado'));
});

// ---------- deliveries (store account + active seller) ----------

const listDeliveries = asyncHandler(async (req, res) => {
  res.json(success(await ventaService.listDeliveries(req.sucursal)));
});

const markDelivered = asyncHandler(async (req, res) => {
  const venta = await ventaService.markDelivered({
    sucursal: req.sucursal,
    vendedor: req.vendedor,
    ventaId: req.params.ventaId,
  });
  res.json(success(venta, 'Envío marcado como entregado'));
});

// ---------- clients (store account + active seller) ----------

const searchClients = asyncHandler(async (req, res) => {
  res.json(success(await clienteService.search(req.query.q)));
});

const createClient = asyncHandler(async (req, res) => {
  const { name, phone, email } = req.body;
  const result = await clienteService.create({ name, phone, email });
  const message = result.inviteSent
    ? 'Cliente registrado. Le enviamos un correo para que defina su contraseña'
    : 'Cliente registrado, pero no se pudo enviar el correo de invitación';
  res.status(201).json(success(result, message));
});

module.exports = {
  searchClients,
  createClient,
  listCatalog,
  createSale,
  getSale,
  listWebOrders,
  closeWebOrder,
  listDeliveries,
  markDelivered,
  listStores,
  getDailySummary,
  listSellers,
  createSeller,
  updateSeller,
  linkSellerToMe,
  unlinkSellerFromMe,
  listStoreSellers,
  selectSeller,
  getSession,
};
