const { Schema, model } = require("mongoose");

// Append-only ledger: why a store's stock of a product changed.
// `cantidad` is the signed change, `saldo` the stock right after it.
const TIPOS_MOVIMIENTO = ["venta", "reserva", "liberacion", "ajuste", "reposicion"];

const schema = new Schema(
  {
    producto: {
      type: Schema.Types.ObjectId,
      ref: "Producto",
      required: true,
    },
    sucursal: {
      type: Schema.Types.ObjectId,
      ref: "Sucursal",
      required: true,
    },
    tipo: {
      type: String,
      enum: TIPOS_MOVIMIENTO,
      required: true,
    },
    cantidad: {
      type: Number,
      required: true,
    },
    saldo: {
      type: Number,
      required: true,
    },
    motivo: String,
  },
  { timestamps: { createdAt: true, updatedAt: false } }
);

schema.index({ producto: 1, sucursal: 1, createdAt: -1 });

module.exports = model("MovimientoStock", schema);
module.exports.TIPOS_MOVIMIENTO = TIPOS_MOVIMIENTO;
