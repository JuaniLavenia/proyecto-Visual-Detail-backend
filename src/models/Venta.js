const { Schema, model } = require('mongoose');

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
    total: { type: Number, required: true, min: 0 },
    medioPago: { type: String, enum: MEDIOS_PAGO, required: true },
    // The web order this sale closed (its stock was already reserved); null
    // for a sale made at the counter
    pedidoOrigen: { type: Schema.Types.ObjectId, ref: 'Pedido', default: null },
  },
  { timestamps: true }
);

ventaSchema.index({ sucursal: 1, createdAt: -1 });
// A web order is closed by one sale at most
ventaSchema.index(
  { pedidoOrigen: 1 },
  { unique: true, partialFilterExpression: { pedidoOrigen: { $type: 'objectId' } } }
);

const Venta = model('Venta', ventaSchema);
Venta.MEDIOS_PAGO = MEDIOS_PAGO;

module.exports = Venta;
