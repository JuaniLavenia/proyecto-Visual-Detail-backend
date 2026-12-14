const { Schema, model } = require('mongoose');
const { direccionSchema } = require('./User');
const { MAX_COSTO_ENVIO } = require('../validators/entrega.validators');

// Payment methods of v1 (pending owner confirmation, see odd/tasks/pos-sales.md S4)
const MEDIOS_PAGO = ['efectivo', 'transferencia', 'debito', 'credito', 'mercadopago'];

// One sold product, priced by the server at the moment of the sale
const lineaSchema = new Schema(
  {
    producto: { type: Schema.Types.ObjectId, ref: 'Producto', required: true },
    nombre: { type: String, required: true },
    capacity: { type: String },
    precioUnitario: { type: Number, required: true, min: 0 },
    cantidad: { type: Number, required: true, min: 1 },
    subtotal: { type: Number, required: true, min: 0 },
  },
  { _id: false }
);

const ESTADOS_ENTREGA = ['pendiente', 'entregado'];

// A sale to deliver: the address is a snapshot, and the delivery is marked
// done once (who and when are snapshots too)
const entregaSchema = new Schema(
  {
    direccion: { type: direccionSchema, required: true },
    estado: { type: String, enum: ESTADOS_ENTREGA, default: 'pendiente', required: true },
    entregadoEn: { type: Date, default: null },
    entregadoPor: { type: String, default: null },
  },
  { _id: false }
);

/**
 * A sale made at a store (sales mode). Separate from Pedido (web orders).
 * Seller name and product names/prices are snapshots, so the ticket never
 * changes when the catalog or the seller does.
 */
const ventaSchema = new Schema(
  {
    numeroVenta: { type: Number, required: true, unique: true },
    sucursal: { type: Schema.Types.ObjectId, ref: 'Sucursal', required: true, index: true },
    vendedor: { type: Schema.Types.ObjectId, ref: 'Vendedor', required: true },
    vendedorNombre: { type: String, required: true },
    // null = consumidor final; the name is a snapshot for the ticket
    cliente: { type: Schema.Types.ObjectId, ref: 'User', default: null },
    clienteNombre: { type: String, default: null },
    lineas: {
      type: [lineaSchema],
      validate: {
        validator: (value) => Array.isArray(value) && value.length > 0,
        message: 'La venta tiene que tener al menos un producto',
      },
    },
    // Lines plus `costoEnvio` (sales from before deliveries have no shipping: total unchanged)
    total: { type: Number, required: true, min: 0 },
    // Shipping cost set by hand; 0 without delivery or when none is charged
    costoEnvio: { type: Number, default: 0, min: 0, max: MAX_COSTO_ENVIO },
    // null = handed over at the counter (and a closed retiro order); an
    // object = a delivery, pending until the seller marks it delivered
    entrega: { type: entregaSchema, default: null },
    medioPago: { type: String, enum: MEDIOS_PAGO, required: true },
    // The web order this sale closed (its stock was already reserved); null
    // for a sale made at the counter
    pedidoOrigen: { type: Schema.Types.ObjectId, ref: 'Pedido', default: null },
  },
  { timestamps: true }
);

ventaSchema.index({ sucursal: 1, createdAt: -1 });
// The pending deliveries list of a store
ventaSchema.index({ sucursal: 1, 'entrega.estado': 1, createdAt: 1 });
// A web order is closed by one sale at most
ventaSchema.index(
  { pedidoOrigen: 1 },
  { unique: true, partialFilterExpression: { pedidoOrigen: { $type: 'objectId' } } }
);

const Venta = model('Venta', ventaSchema);
Venta.MEDIOS_PAGO = MEDIOS_PAGO;
Venta.ESTADOS_ENTREGA = ESTADOS_ENTREGA;

module.exports = Venta;
