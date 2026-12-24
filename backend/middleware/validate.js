/**
 * Zod-based request validation middleware.
 */
const { ValidationError } = require('../utils/errors');

function validate(schema, target = 'body') {
  return (req, res, next) => {
    const result = schema.safeParse(req[target]);
    if (!result.success) {
      const details = result.error.issues.map((issue) => ({
        field: issue.path.join('.'),
        message: issue.message
      }));
      return next(new ValidationError('Request validation failed.', details));
    }
    req[target] = result.data;
    return next();
  };
}

module.exports = { validate };
