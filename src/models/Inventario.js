const { Schema, model } = require("mongoose");

// Stock of one product at one store: the source of truth for stock.
// Write it only through services/inventory.service.js, which also records the
// MovimientoStock and keeps the Product.stock mirror in sync.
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
    cantidad: {
      type: Number,
      required: true,
      min: 0,
    },
  },
  { timestamps: true }
);

schema.index({ producto: 1, sucursal: 1 }, { unique: true });

module.exports = model("Inventario", schema);
