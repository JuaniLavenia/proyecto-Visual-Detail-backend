const { Schema, model } = require('mongoose');

/**
 * A seller who works at one or more stores. Sellers are not site users:
 * they never log in; the store account picks the active seller with a PIN.
 * Sellers are deactivated, never deleted, so past sales keep their seller.
 */
const vendedorSchema = new Schema(
  {
    nombre: {
      type: String,
      required: true,
      trim: true,
      maxlength: 60,
    },
    // bcrypt hash of the PIN; never returned by default
    pinHash: {
      type: String,
      required: true,
      select: false,
    },
    sucursales: {
      type: [{ type: Schema.Types.ObjectId, ref: 'Sucursal' }],
      validate: {
        validator: (value) => Array.isArray(value) && value.length > 0,
        message: 'El vendedor tiene que trabajar en al menos una sucursal',
      },
    },
    activo: {
      type: Boolean,
      default: true,
    },
    // Wrong PINs in a row; reset on a right PIN or when the lockout starts
    intentosFallidos: {
      type: Number,
      default: 0,
      min: 0,
    },
    // While in the future, the PIN is not even checked
    bloqueadoHasta: {
      type: Date,
      default: null,
    },
  },
  { timestamps: true }
);

vendedorSchema.index({ sucursales: 1, activo: 1 });

module.exports = model('Vendedor', vendedorSchema);
