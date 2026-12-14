const User = require('../models/User');
const userService = require('./user.service');
const passwordResetService = require('./password-reset.service');
const { AppError } = require('../middleware/error.middleware');
const { escapeRegex } = require('./product-query');

// Accounts a store can sell to and look up (never admins or store accounts)
const CLIENT_ROLES = ['minorista', 'mayorista'];
// Only what the seller needs: who it is and which price applies
const CLIENT_FIELDS = 'name phone role';
// The search also returns the delivery address, to prefill a sale "para enviar"
const SEARCH_FIELDS = `${CLIENT_FIELDS} direccion`;
const MIN_SEARCH_LENGTH = 2;
const SEARCH_LIMIT = 10;
// Clients created at the store may not open the mail the same day
const STORE_INVITE_DAYS = 7;

const activeClientFilter = () => ({ role: { $in: CLIENT_ROLES }, isActive: { $ne: false } });

const isActiveClient = (user) => CLIENT_ROLES.includes(user.role) && user.isActive !== false;

const minimal = ({ _id, name, phone, role }) => ({ _id, name, phone, role });

const clienteService = {
  /** Active clients whose name, email or phone matches the text (at most 10), with their address if any */
  async search(text) {
    const q = typeof text === 'string' ? text.trim() : '';
    if (q.length < MIN_SEARCH_LENGTH) return [];

    const regex = { $regex: escapeRegex(q), $options: 'i' };
    const or = [{ name: regex }, { email: regex }];
    // Phones are stored as "+" and digits: match the digits however typed
    const digits = q.replace(/\D/g, '');
    if (digits.length >= 4) or.push({ phone: { $regex: digits } });

    return User.find({ ...activeClientFilter(), $or: or })
      .select(SEARCH_FIELDS)
      .sort({ name: 1 })
      .limit(SEARCH_LIMIT)
      .lean();
  },

  /**
   * Registers a new client from the store: a full web account, always
   * minorista (only an admin promotes to mayorista), invited by mail to set
   * its own password. An email already used by a client answers
   * 409 CLIENT_EXISTS with that client, so the seller can pick it instead.
   */
  async create({ name, phone, email }) {
    const normalizedEmail = String(email).trim().toLowerCase();
    const existing = await User.findOne({ email: normalizedEmail })
      .select(`${CLIENT_FIELDS} isActive`)
      .lean();
    if (existing) {
      if (isActiveClient(existing)) {
        throw new AppError('Ese email ya es de un cliente registrado', 409, 'CLIENT_EXISTS', {
          cliente: minimal(existing),
        });
      }
      // Admins, store accounts and inactive accounts are not offered
      throw new AppError('El correo ya está en uso por otro usuario', 409, 'EMAIL_IN_USE');
    }

    const user = await userService.createByAdmin({ name, phone, email: normalizedEmail, role: 'minorista' });

    // The client stays created if the mail fails: an admin can resend it
    let inviteSent = true;
    try {
      await passwordResetService.sendInviteMail(user, { days: STORE_INVITE_DAYS });
    } catch (err) {
      console.error('Store invite mail failed:', err.code || err.message);
      inviteSent = false;
    }
    return { cliente: minimal(user), inviteSent };
  },

  /** The client of a sale; unknown, inactive or non-client: 400 CLIENT_NOT_FOUND */
  async findForSale(id) {
    const cliente = await User.findOne({ _id: id, ...activeClientFilter() })
      .select(CLIENT_FIELDS)
      .lean();
    if (!cliente) throw new AppError('El cliente no existe o está dado de baja', 400, 'CLIENT_NOT_FOUND');
    return cliente;
  },
};

module.exports = clienteService;
