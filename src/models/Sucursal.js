const { Schema, model } = require("mongoose");

// A physical store. Exactly one is `principal`: the web store sells from its
// stock (see services/inventory.service.js).
const schema = new Schema(
  {
    nombre: {
      type: String,
      required: true,
      trim: true,
      unique: true,
    },
    principal: {
      type: Boolean,
      default: false,
    },
    activa: {
      type: Boolean,
      default: true,
    },
  },
  { timestamps: true }
);

// At most one main store, even under concurrent upserts
schema.index({ principal: 1 }, { unique: true, partialFilterExpression: { principal: true } });

module.exports = model("Sucursal", schema);
