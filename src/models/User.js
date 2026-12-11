const bcrypt = require("bcryptjs");
const { Schema, model } = require("mongoose");
const {
  MAX_CALLE_LENGTH,
  MAX_CIUDAD_LENGTH,
  MAX_INDICACIONES_LENGTH,
} = require("../validators/entrega.validators");

// "Simple" delivery address, also snapshotted on web orders and store sales
// (see validators/entrega.validators.js). Optional notes: floor, apartment, directions.
const direccionSchema = new Schema(
  {
    calle: { type: String, required: true, trim: true, maxlength: MAX_CALLE_LENGTH },
    ciudad: { type: String, required: true, trim: true, maxlength: MAX_CIUDAD_LENGTH },
    indicaciones: { type: String, trim: true, maxlength: MAX_INDICACIONES_LENGTH },
  },
  { _id: false }
);

const userSchema = new Schema({
  email: {
    type: String,
    required: true,
    trim: true,
    unique: true,
    lowercase: true,
  },
  password: {
    type: String,
    required: true,
  },
  // SHA-256 hex digest of the current refresh token, never the token itself
  // (see services/auth.service.js). null = no active session.
  refreshToken: {
    type: String,
    default: null,
  },
  // "sucursal" is a store account: it only reaches the sales mode
  // (see middleware/auth.middleware.js)
  role: {
    type: String,
    enum: ["minorista", "mayorista", "admin", "sucursal"],
    default: "minorista",
  },
  // The store a "sucursal" account sells for; unset for every other role
  sucursal: {
    type: Schema.Types.ObjectId,
    ref: "Sucursal",
    default: undefined,
    required: [
      function () {
        return this.role === "sucursal";
      },
      "Una cuenta de sucursal tiene que tener una sucursal",
    ],
  },
  name: {
    type: String,
    trim: true,
    maxlength: 80,
  },
  // Contact phone, normalized to an optional leading "+" and digits only
  // (see validators/pedido.validators.js). Saved from checkout.
  phone: {
    type: String,
    trim: true,
  },
  // Delivery address confirmed at checkout; unset until the user gives one
  direccion: {
    type: direccionSchema,
    default: undefined,
  },
  // Documents created before this field existed lack it: treat missing as active
  // (check `isActive === false`, never `!isActive`).
  isActive: {
    type: Boolean,
    default: true,
  },
}, { timestamps: true });

userSchema.pre("save", async function () {
  // Only hash if password is modified (new or changed). A hashing error
  // rejects the hook and fails the save: never store a plain-text password.
  if (this.isModified("password")) {
    this.password = await bcrypt.hash(this.password, 12);
  }
});

userSchema.methods.comparePassword = async function (password) {
  return await bcrypt.compare(password, this.password);
};

userSchema.methods.toJSON = function () {
  const obj = this.toObject();
  delete obj.password;
  delete obj.refreshToken;
  return obj;
};

const User = model("User", userSchema);

User.direccionSchema = direccionSchema;

module.exports = User;
