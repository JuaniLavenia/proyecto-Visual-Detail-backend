/**
 * Centralized Error Handling Middleware
 * Handles all errors consistently
 */

// Internals (stack traces, raw messages) are exposed only when NODE_ENV is
// explicitly `development`: a deploy that forgets NODE_ENV stays safe.
// Read per request rather than from the config default (`development`).
const isDevelopment = () => process.env.NODE_ENV === 'development';

const { isTransientTransactionError } = require('../utils/with-transaction');

class AppError extends Error {
  constructor(message, statusCode, code = null, details = undefined) {
    super(message);
    this.statusCode = statusCode;
    this.code = code;
    // Optional data the client needs to act on the error (sent as error.details)
    if (details !== undefined) this.details = details;
    this.isOperational = true;
    Error.captureStackTrace(this, this.constructor);
  }
}

const errorMiddleware = (err, req, res, next) => {
  // Default error
  let statusCode = err.statusCode || err.status || 500;
  let message = err.message || 'Internal server error';
  let code = err.code || 'INTERNAL_ERROR';

  // Handle specific error types
  if (err.type === 'entity.parse.failed') {
    // Malformed JSON body (body-parser): never echo the raw body
    statusCode = 400;
    message = 'JSON inválido';
    code = 'INVALID_JSON';
  } else if (err.name === 'ValidationError') {
    statusCode = 400;
    message = 'Validation error';
    code = 'VALIDATION_ERROR';
  } else if (err.name === 'CastError') {
    statusCode = 400;
    message = 'Invalid ID format';
    code = 'INVALID_ID';
  } else if (isTransientTransactionError(err)) {
    // Another transaction wrote the same document first and the retries (if
    // any) ran out: nothing was saved, the client can simply try again
    statusCode = 409;
    message = 'Hubo otra operación al mismo tiempo. Intentá de nuevo';
    code = 'WRITE_CONFLICT';
  } else if ((err.name === 'MongoServerError' || err.name === 'MongoError') && err.code === 11000) {
    statusCode = 409;
    message = 'Duplicate entry';
    code = 'DUPLICATE_ENTRY';
  } else if (err.name === 'MulterError') {
    statusCode = err.code === 'LIMIT_FILE_SIZE' ? 413 : 400;
    message = err.code === 'LIMIT_FILE_SIZE' ? 'File too large' : 'Invalid upload';
    code = err.code === 'LIMIT_FILE_SIZE' ? 'FILE_TOO_LARGE' : 'UPLOAD_ERROR';
  } else if (err.name === 'JsonWebTokenError') {
    statusCode = 401;
    message = 'Invalid token';
    code = 'INVALID_TOKEN';
  } else if (err.name === 'TokenExpiredError') {
    statusCode = 401;
    message = 'Token expired';
    code = 'TOKEN_EXPIRED';
  } else if (!err.isOperational) {
    // Hide internal errors unless explicitly in development
    if (!isDevelopment()) {
      message = 'Internal server error';
    }
  }

  // Unexpected failures are always logged (stack stays server-side outside
  // development); in development every error is logged
  if (isDevelopment() || statusCode >= 500) {
    console.error('Error:', err.message);
    console.error('Stack:', err.stack);
  }

  // Response format
  const response = {
    success: false,
    error: {
      message,
      ...(code && { code }),
      ...(err.isOperational && err.details !== undefined && { details: err.details })
    }
  };

  // Add stack trace in development only (a parse error carries no useful one)
  if (isDevelopment() && err.stack && code !== 'INVALID_JSON') {
    response.error.stack = err.stack;
  }

  res.status(statusCode).json(response);
};

// Async handler wrapper to catch errors
const asyncHandler = (fn) => (req, res, next) => {
  Promise.resolve(fn(req, res, next)).catch(next);
};

module.exports = {
  AppError,
  errorMiddleware,
  asyncHandler
};