/**
 * Request validation middleware using Zod schemas
 * Formats errors as specified in Blueprint Section 7.1 & 13.1:
 * HTTP 422:
 * {
 *   "success": false,
 *   "error": {
 *     "code": "VALIDATION_ERROR",
 *     "message": "Validation failed",
 *     "details": [
 *       { "field": "name", "message": "Name must be between 2 and 50 characters" }
 *     ]
 *   }
 * }
 */
export const validate = (schema) => async (req, res, next) => {
  try {
    const parsed = await schema.parseAsync({
      body: req.body,
      query: req.query,
      params: req.params,
      cookies: req.cookies,
    });

    // Replace request fields with cleaned/parsed fields (Express 5 makes req.query a prototype getter)
    if (parsed.body) req.body = parsed.body;
    if (parsed.query) {
      Object.defineProperty(req, 'query', {
        value: parsed.query,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }
    if (parsed.params) {
      Object.defineProperty(req, 'params', {
        value: parsed.params,
        writable: true,
        enumerable: true,
        configurable: true,
      });
    }

    next();
  } catch (err) {
    const issues = err.issues || err.errors;
    if (Array.isArray(issues)) {
      const details = issues.map((e) => ({
        field: e.path[e.path.length - 1] || e.path.join('.'),
        message: e.message,
      }));

      return res.status(422).json({
        success: false,
        error: {
          code: 'VALIDATION_ERROR',
          message: 'Validation failed',
          details,
        },
      });
    }

    next(err);
  }
};

export default validate;
