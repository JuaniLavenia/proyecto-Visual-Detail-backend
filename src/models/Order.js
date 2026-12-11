const { Schema, model } = require("mongoose");
const { nextOrderNumber } = require("../services/order-counter");
const { direccionSchema } = require("./User");
const { TIPOS_ENTREGA, MAX_COSTO_ENVIO } = require("../validators/entrega.validators");

const pedidoSchema = new Schema({
  numeroPedido: {
    type: Number,
    unique: true,
  },
  usuario: {
    type: Schema.Types.ObjectId,
    ref: "User",
    required: true,
    index: true,
  },
  // producto and precio are missing on legacy orders, so they stay optional
  productos: [
    {
      producto: {
        type: Schema.Types.ObjectId,
        ref: "Producto",
      },
      nombre: String,
      cantidad: Number,
      // Unit price snapshot at order time
      precio: {
        type: Number,
        min: 0,
      },
    },
  ],
  // Sum of precio * cantidad; missing on legacy orders
  total: {
    type: Number,
    min: 0,
  },
  estado: {
    type: String,
    enum: ["Pendiente", "Completado", "Cancelado"],
    default: "Pendiente",
    index: true,
  },
  // Snapshot of the customer's phone at order time
  telefono: {
    type: String,
    trim: true,
  },
  // Whether the order currently holds its stock at the main store. Orders
  // from before stock reservations never took any, so they lack it (false).
  stockReservado: {
    type: Boolean,
    default: false,
  },
  // How the client gets it. Orders from before deliveries lack the field:
  // read a missing value as "retiro".
  tipoEntrega: {
    type: String,
    enum: TIPOS_ENTREGA,
    default: "retiro",
  },
  // Snapshot of the delivery address at order time (only for "envio")
  direccionEnvio: {
    type: direccionSchema,
    default: undefined,
  },
  // Shipping cost agreed with the client; 0 until the owner sets it when
  // closing the order at the store
  costoEnvio: {
    type: Number,
    default: 0,
    min: 0,
    max: MAX_COSTO_ENVIO,
  },
  // The store sale that closed this order (sales mode). From then on the
  // order and its stock belong to that sale, so its status no longer changes.
  venta: {
    type: Schema.Types.ObjectId,
    ref: "Venta",
    default: null,
  },
}, { timestamps: true });

// Atomic numbering (counter + $inc): concurrent orders never share a number
pedidoSchema.pre("save", async function () {
  if (!this.numeroPedido) {
    this.numeroPedido = await nextOrderNumber();
  }
});

const Pedido = model("Pedido", pedidoSchema);
module.exports = Pedido;
