/**
 * Password Reset Service
 * Issues password reset links by e-mail and applies password resets.
 *
 * Reset tokens are JWTs signed with JWT_SECRET + the current password hash,
 * so a token stops working as soon as the password changes (single use).
 */

const jwt = require('jsonwebtoken');
const mongoose = require('mongoose');
const User = require('../models/User');
const config = require('../config');
const mailer = require('../utils/mailer');
const { sanitizeFindQuery } = require('../utils/query-sanitizer');
const { AppError } = require('../middleware/error.middleware');
const { USER_INACTIVE_MESSAGE } = require('./auth.service');

const RESET_TOKEN_EXPIRY = '15m';
// Every "forgot password" request takes at least this long, well above the
// ~4 s SMTP send measured from Netlify, so latency does not reveal registered e-mails
const FORGOT_MIN_RESPONSE_MS = 8000;
// Invites for admin-created users: same token design, longer window
const INVITE_TOKEN_EXPIRY = '72h';
const INVITE_VALIDITY_LABEL = '72 horas';

const invalidTokenError = () =>
  new AppError('El link de recuperación es inválido', 400, 'INVALID_RESET_TOKEN');

const buildResetMail = (link) => ({
  subject: 'Restablecer contraseña - Visual-Detailing',
  html: `<!DOCTYPE html>
<html lang="es">
  <body>
    <h1>¿Olvidaste tu contraseña?</h1>
    <p>¡No te preocupes! Te enviamos un link para que puedas restablecer tu contraseña. El link es válido por 15 minutos.</p>
    <p><a href="${link}">Hacé click acá para restablecer tu contraseña</a></p>
    <p>Si no solicitaste este cambio, podés ignorar este correo.</p>
    <p>¡Gracias por utilizar nuestros servicios!<br>Saludos,<br>El equipo de Visual-Detailing</p>
  </body>
</html>`,
  text: [
    '¿Olvidaste tu contraseña?',
    '',
    '¡No te preocupes! Usá el siguiente link para restablecer tu contraseña. El link es válido por 15 minutos:',
    link,
    '',
    'Si no solicitaste este cambio, podés ignorar este correo.',
    '',
    'Saludos,',
    'El equipo de Visual-Detailing',
  ].join('\n'),
});

const buildInviteMail = (link, validity = INVITE_VALIDITY_LABEL) => ({
  subject: 'Bienvenido a Visual Detail - Definí tu contraseña',
  html: `<!DOCTYPE html>
<html lang="es">
  <body>
    <h1>¡Bienvenido a Visual Detail!</h1>
    <p>Te crearon una cuenta en Visual Detail. Para empezar a usarla, definí tu contraseña con el siguiente link. El link es válido por ${validity}.</p>
    <p><a href="${link}">Hacé click acá para definir tu contraseña</a></p>
    <p>Si el link expiró, pedí uno nuevo desde "¿Olvidaste tu contraseña?" o contactá a un administrador.</p>
    <p>Saludos,<br>El equipo de Visual-Detailing</p>
  </body>
</html>`,
  text: [
    '¡Bienvenido a Visual Detail!',
    '',
    `Te crearon una cuenta en Visual Detail. Para empezar a usarla, definí tu contraseña con el siguiente link. El link es válido por ${validity}:`,
    link,
    '',
    'Si el link expiró, pedí uno nuevo desde "¿Olvidaste tu contraseña?" o contactá a un administrador.',
    '',
    'Saludos,',
    'El equipo de Visual-Detailing',
  ].join('\n'),
});

class PasswordResetService {
  constructor() {
    // Replaceable in tests
    this.sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  }

  /**
   * Build the frontend reset link for a user
   */
  buildResetLink(user, expiresIn = RESET_TOKEN_EXPIRY) {
    const token = jwt.sign({ uid: user.id }, config.get('jwt.secret') + user.password, {
      expiresIn,
    });
    const baseUrl = config.get('app.frontendUrl').replace(/\/+$/, '');
    // Query param, not a path segment: the JWT contains dots and SPA dev
    // servers treat a dotted last segment as a static file (404).
    return `${baseUrl}/reset/${user.id}?token=${encodeURIComponent(token)}`;
  }

  /**
   * Send the reset mail. Rejects when the mail could not be sent.
   */
  async sendResetMail(user) {
    const { subject, html, text } = buildResetMail(this.buildResetLink(user));
    await mailer.sendMail({ to: user.email, subject, html, text });
  }

  /**
   * Send the welcome mail to an admin-created user so they set their own
   * password. Uses the reset link (resetPassword applies it) with a 72 h
   * expiry. Rejects when the mail could not be sent.
   */
  async sendInviteMail(user, { days } = {}) {
    // Clients created at the store get a longer window (they may not open
    // the mail the same day); admin invites keep the default
    const link = this.buildResetLink(user, days ? `${days}d` : INVITE_TOKEN_EXPIRY);
    const { subject, html, text } = buildInviteMail(link, days ? `${days} días` : INVITE_VALIDITY_LABEL);
    await mailer.sendMail({ to: user.email, subject, html, text });
  }

  /**
   * Public "forgot password" flow.
   * Always resolves so the response does not reveal whether the e-mail exists.
   * The mail is sent before resolving (a serverless function freezes once
   * the response is out), and every outcome waits the same minimum time so
   * the SMTP round trip does not reveal it either.
   */
  async requestPasswordReset(email) {
    await Promise.all([
      this.sendResetMailIfAllowed(email),
      this.sleep(FORGOT_MIN_RESPONSE_MS),
    ]);
  }

  async sendResetMailIfAllowed(email) {
    const normalizedEmail = String(email).trim().toLowerCase();
    const user = await User.findOne(sanitizeFindQuery({ email: normalizedEmail }));
    // Inactive users get the same silent outcome as unknown e-mails
    if (!user || user.isActive === false) {
      return;
    }

    try {
      await this.sendResetMail(user);
    } catch (err) {
      // Log only the failure reason, never credentials or the reset link
      console.error('Password reset mail failed:', err.code || err.message);
    }
  }

  /**
   * Admin flow: send the reset link to a given user.
   * Unlike the public flow, failures are surfaced to the caller.
   */
  async sendResetLinkToUser(id) {
    const user = mongoose.isValidObjectId(id) ? await User.findById(id) : null;
    if (!user) {
      throw new AppError('Usuario no encontrado', 404, 'USER_NOT_FOUND');
    }
    // Admin-only endpoint, so naming the state reveals nothing new; the link
    // would be useless anyway because login rejects inactive users.
    if (user.isActive === false) {
      throw new AppError(
        'El usuario está desactivado. Reactivalo antes de enviarle el link de recuperación',
        409,
        'USER_INACTIVE'
      );
    }

    try {
      await this.sendResetMail(user);
    } catch (err) {
      console.error('Password reset mail failed:', err.code || err.message);
      throw new AppError('No se pudo enviar el correo de recuperación', 502, 'MAIL_SEND_FAILED');
    }
  }

  /**
   * Apply a password reset and revoke the stored refresh token
   */
  async resetPassword(id, token, password) {
    const user = mongoose.isValidObjectId(id) ? await User.findById(id) : null;
    if (!user) {
      throw invalidTokenError();
    }

    let decoded;
    try {
      decoded = jwt.verify(token, config.get('jwt.secret') + user.password, {
        algorithms: ['HS256'],
      });
    } catch (err) {
      if (err instanceof jwt.TokenExpiredError) {
        throw new AppError('El link de recuperación expiró', 400, 'RESET_TOKEN_EXPIRED');
      }
      throw invalidTokenError();
    }

    if (decoded.uid !== user.id) {
      throw invalidTokenError();
    }

    // A link sent before the account was deactivated must not set a password.
    // Checked after the token, so only a valid link holder learns the status.
    if (user.isActive === false) {
      throw new AppError(USER_INACTIVE_MESSAGE, 403, 'USER_INACTIVE');
    }

    // Must go through save() so the pre-save hook hashes the password
    user.password = password;
    user.refreshToken = null;
    await user.save();
  }
}

module.exports = new PasswordResetService();
