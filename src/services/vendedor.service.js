const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const config = require('../config');
const Vendedor = require('../models/Vendedor');
const Sucursal = require('../models/Sucursal');
const { AppError } = require('../middleware/error.middleware');
const { getMainStore } = require('./inventory.service');

const PIN_COST = 12;
// Wrong PINs in a row before the seller is locked, and for how long
const MAX_PIN_ATTEMPTS = 5;
const PIN_LOCK_MS = 15 * 60 * 1000;
const SELLER_TOKEN_TYPE = 'seller';

// Fields an admin sees; never the PIN hash
const ADMIN_FIELDS = 'nombre sucursales activo bloqueadoHasta usuario createdAt updatedAt';

const notFound = () => new AppError('Vendedor no encontrado', 404, 'VENDEDOR_NOT_FOUND');

const alreadyLinked = () =>
  new AppError('Este vendedor ya está vinculado a otro usuario', 409, 'SELLER_ALREADY_LINKED');

const isDuplicateKey = (err) => err?.code === 11000;

const minutesLeft = (until, now) => Math.max(1, Math.ceil((until.getTime() - now) / 60000));

const lockedError = (until, now) =>
  new AppError(
    `PIN bloqueado por demasiados intentos. Probá de nuevo en ${minutesLeft(until, now)} minuto(s)`,
    429,
    'PIN_LOCKED'
  );

/** Every store id must exist; an empty or missing list means the main store */
const resolveStores = async (sucursales) => {
  if (!sucursales || sucursales.length === 0) {
    return [(await getMainStore())._id];
  }
  const ids = [...new Set(sucursales.map(String))];
  const found = await Sucursal.countDocuments({ _id: { $in: ids } });
  if (found !== ids.length) {
    throw new AppError('Alguna de las sucursales no existe', 400, 'SUCURSAL_NOT_FOUND');
  }
  return ids;
};

const toAdmin = (doc) => {
  const { _id, nombre, sucursales, activo, bloqueadoHasta, usuario = null, createdAt, updatedAt } = doc;
  return { _id, nombre, sucursales, activo, bloqueadoHasta, usuario, createdAt, updatedAt };
};

const vendedorService = {
  MAX_PIN_ATTEMPTS,
  PIN_LOCK_MS,

  listStores() {
    return Sucursal.find({}, 'nombre principal activa').sort({ principal: -1, nombre: 1 }).lean();
  },

  listForAdmin() {
    return Vendedor.find({}, ADMIN_FIELDS).sort({ activo: -1, nombre: 1 }).lean();
  },

  async create({ nombre, pin, sucursales }) {
    const vendedor = await Vendedor.create({
      nombre,
      pinHash: await bcrypt.hash(pin, PIN_COST),
      sucursales: await resolveStores(sucursales),
    });
    return toAdmin(vendedor.toObject());
  },

  /** A new PIN also clears any lockout, so the admin can unlock a seller */
  async update(id, { nombre, pin, sucursales, activo }) {
    const set = {};
    if (nombre !== undefined) set.nombre = nombre;
    if (activo !== undefined) set.activo = activo;
    if (sucursales !== undefined) set.sucursales = await resolveStores(sucursales);
    if (pin !== undefined) {
      set.pinHash = await bcrypt.hash(pin, PIN_COST);
      set.intentosFallidos = 0;
      set.bloqueadoHasta = null;
    }
    const vendedor = await Vendedor.findByIdAndUpdate(id, { $set: set }, {
      new: true,
      runValidators: true,
      projection: ADMIN_FIELDS,
    }).lean();
    if (!vendedor) throw notFound();
    return vendedor;
  },

  /**
   * "Soy yo": links an active seller to this user, so the user acts as that
   * seller from the admin. A user has one seller at most: the one linked
   * before is unlinked. A seller linked to another user is refused.
   * `usuario: null` in a filter also matches sellers from before the field.
   */
  async linkToUser(id, userId) {
    const vendedor = await Vendedor.findOne({ _id: id, activo: true }, ADMIN_FIELDS).lean();
    if (!vendedor) throw notFound();
    if (vendedor.usuario && String(vendedor.usuario) !== String(userId)) throw alreadyLinked();

    // The unique index allows one seller per user, so the previous one is
    // unlinked first, and linked back if this link does not go through
    const previous = await Vendedor.findOne({ usuario: userId, _id: { $ne: id } }, '_id').lean();
    if (previous) await Vendedor.updateOne({ _id: previous._id, usuario: userId }, { $set: { usuario: null } });
    const restorePrevious = async () => {
      if (!previous) return;
      try {
        await Vendedor.updateOne({ _id: previous._id, usuario: null }, { $set: { usuario: userId } });
      } catch (err) {
        // Another seller got linked to this user meanwhile: that one stays
        if (!isDuplicateKey(err)) throw err;
      }
    };

    let linked;
    try {
      linked = await Vendedor.findOneAndUpdate(
        { _id: id, activo: true, usuario: { $in: [null, userId] } },
        { $set: { usuario: userId } },
        { new: true, projection: ADMIN_FIELDS }
      ).lean();
    } catch (err) {
      // Another seller got linked to this user at the same time
      if (isDuplicateKey(err)) {
        await restorePrevious();
        throw alreadyLinked();
      }
      throw err;
    }
    if (!linked) {
      // Taken by another user (or deactivated) since the check above
      await restorePrevious();
      throw alreadyLinked();
    }
    return toAdmin(linked);
  },

  /** Unlinks a seller, only when it is linked to this user */
  async unlinkFromUser(id, userId) {
    const unlinked = await Vendedor.findOneAndUpdate(
      { _id: id, usuario: userId },
      { $set: { usuario: null } },
      { new: true, projection: ADMIN_FIELDS }
    ).lean();
    if (!unlinked) {
      throw new AppError('Este vendedor no está vinculado a tu usuario', 404, 'SELLER_NOT_LINKED');
    }
    return toAdmin(unlinked);
  },

  /** The active seller linked to this user, or null */
  findLinkedActive(userId) {
    return Vendedor.findOne({ usuario: userId, activo: true }, 'nombre').lean();
  },

  /** Active sellers of a store, for the "who is selling" picker */
  listForStore(sucursalId) {
    return Vendedor.find({ sucursales: sucursalId, activo: true }, 'nombre').sort({ nombre: 1 }).lean();
  },

  findActiveForStore(vendedorId, sucursalId) {
    return Vendedor.findOne({ _id: vendedorId, sucursales: sucursalId, activo: true }, 'nombre').lean();
  },

  /**
   * Checks the seller PIN and returns a seller token bound to this store
   * account and store. After MAX_PIN_ATTEMPTS wrong PINs in a row the seller
   * is locked for PIN_LOCK_MS.
   *
   * Each attempt is counted BEFORE the PIN is compared, with one atomic
   * conditional update (only while not locked and under the limit), so a
   * burst of parallel guesses can never check more than MAX_PIN_ATTEMPTS
   * PINs: the rest find no attempt left and are refused as locked.
   */
  async selectSeller({ sucursalId, userId, vendedorId, pin, now = Date.now() }) {
    const scope = { _id: vendedorId, sucursales: sucursalId, activo: true };
    const vendedor = await Vendedor.findOneAndUpdate(
      {
        ...scope,
        // $not also matches a document without the counter (stored without defaults)
        intentosFallidos: { $not: { $gte: MAX_PIN_ATTEMPTS } },
        $or: [{ bloqueadoHasta: null }, { bloqueadoHasta: { $lte: new Date(now) } }],
      },
      { $inc: { intentosFallidos: 1 } },
      { new: true, projection: '+pinHash nombre intentosFallidos' }
    ).lean();

    if (!vendedor) {
      const current = await Vendedor.findOne(scope, 'bloqueadoHasta').lean();
      if (!current) throw notFound();
      // Locked, or every attempt is taken by requests still in flight
      const until = current.bloqueadoHasta && current.bloqueadoHasta.getTime() > now
        ? current.bloqueadoHasta
        : new Date(now + PIN_LOCK_MS);
      throw lockedError(until, now);
    }

    if (!(await bcrypt.compare(pin, vendedor.pinHash))) {
      if (vendedor.intentosFallidos >= MAX_PIN_ATTEMPTS) {
        const until = new Date(now + PIN_LOCK_MS);
        await Vendedor.updateOne({ _id: vendedor._id }, { $set: { intentosFallidos: 0, bloqueadoHasta: until } });
        throw lockedError(until, now);
      }
      const left = MAX_PIN_ATTEMPTS - vendedor.intentosFallidos;
      throw new AppError(`PIN incorrecto. Te quedan ${left} intento(s)`, 400, 'INVALID_PIN');
    }

    await Vendedor.updateOne({ _id: vendedor._id }, { $set: { intentosFallidos: 0, bloqueadoHasta: null } });

    const token = jwt.sign(
      { type: SELLER_TOKEN_TYPE, uid: String(userId), sid: String(sucursalId), vid: String(vendedor._id) },
      config.get('jwt.secret'),
      { expiresIn: config.get('jwt.sellerExpiry') }
    );
    return { token, vendedor: { _id: vendedor._id, nombre: vendedor.nombre } };
  },

  /**
   * Claims of a valid seller token issued to this store account for this
   * store, or null (missing, malformed, expired, or issued to someone else).
   */
  verifySellerToken(token, { userId, sucursalId }) {
    if (typeof token !== 'string' || token.length === 0) return null;
    let claims;
    try {
      claims = jwt.verify(token, config.get('jwt.secret'));
    } catch {
      return null;
    }
    if (claims.type !== SELLER_TOKEN_TYPE) return null;
    if (claims.uid !== String(userId) || claims.sid !== String(sucursalId)) return null;
    return claims;
  },
};

module.exports = vendedorService;
