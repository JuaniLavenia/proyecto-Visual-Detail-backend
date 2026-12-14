const Venta = require('../models/Venta');
const Sucursal = require('../models/Sucursal');
const { AppError } = require('../middleware/error.middleware');

// Argentina has no daylight saving time: a day there is always UTC-3
const ARGENTINA_OFFSET_MS = 3 * 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

const roundMoney = (value) => Math.round(value * 100) / 100;

const storeNotFound = () => new AppError('Sucursal no encontrada', 404, 'STORE_NOT_FOUND');

// Today's date (YYYY-MM-DD) in Argentina
const todayInArgentina = (now) => new Date(now.getTime() - ARGENTINA_OFFSET_MS).toISOString().slice(0, 10);

// [start, end) of an Argentina day, in UTC
const argentinaDayRange = (fecha) => {
  const start = new Date(Date.parse(`${fecha}T00:00:00.000Z`) + ARGENTINA_OFFSET_MS);
  return { $gte: start, $lt: new Date(start.getTime() + DAY_MS) };
};

const findStore = async (sucursalId) => {
  const filter = sucursalId ? { _id: sucursalId } : { principal: true };
  const store = await Sucursal.findOne(filter).lean();
  if (!store) throw storeNotFound();
  return store;
};

const emptyBucket = () => ({ cantidad: 0, total: 0 });

const addTo = (bucket, total) => {
  bucket.cantidad += 1;
  bucket.total = roundMoney(bucket.total + total);
};

/**
 * Summary of one store's sales on one Argentina day. Sales are the only
 * source: a web order closed at the store is a sale with `pedidoOrigen`,
 * so it is counted once. Each total includes its shipping; `envios` is
 * the shipping part of the day.
 */
const daily = async ({ sucursalId, fecha } = {}, { now = new Date() } = {}) => {
  const store = await findStore(sucursalId);
  const day = fecha || todayInArgentina(now);

  const sales = await Venta.find(
    { sucursal: store._id, createdAt: argentinaDayRange(day) },
    { vendedor: 1, vendedorNombre: 1, total: 1, costoEnvio: 1, medioPago: 1, pedidoOrigen: 1 }
  ).lean();

  const resumen = {
    sucursal: { _id: store._id, nombre: store.nombre },
    fecha: day,
    cantidadVentas: 0,
    total: 0,
    envios: 0,
    mostrador: emptyBucket(),
    pedidosWeb: emptyBucket(),
  };
  const byMethod = new Map(Venta.MEDIOS_PAGO.map((medioPago) => [medioPago, emptyBucket()]));
  const bySeller = new Map();

  for (const sale of sales) {
    resumen.cantidadVentas += 1;
    resumen.total = roundMoney(resumen.total + sale.total);
    resumen.envios = roundMoney(resumen.envios + (sale.costoEnvio || 0));
    addTo(sale.pedidoOrigen ? resumen.pedidosWeb : resumen.mostrador, sale.total);

    if (byMethod.has(sale.medioPago)) addTo(byMethod.get(sale.medioPago), sale.total);

    const sellerKey = String(sale.vendedor);
    if (!bySeller.has(sellerKey)) {
      bySeller.set(sellerKey, { vendedor: sale.vendedor, nombre: sale.vendedorNombre, ...emptyBucket() });
    }
    addTo(bySeller.get(sellerKey), sale.total);
  }

  return {
    ...resumen,
    porMedioPago: [...byMethod].map(([medioPago, bucket]) => ({ medioPago, ...bucket })),
    porVendedor: [...bySeller.values()].sort((a, b) => b.total - a.total || a.nombre.localeCompare(b.nombre)),
  };
};

module.exports = { daily, todayInArgentina };
