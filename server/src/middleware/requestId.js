import crypto from 'node:crypto';

const SAFE_REQ_ID = /^[A-Za-z0-9._-]{1,64}$/;

export function requestIdMiddleware(req, res, next) {
  const incoming = req.get?.('X-Request-Id');
  const id = incoming && SAFE_REQ_ID.test(incoming.trim())
    ? incoming.trim()
    : crypto.randomUUID();
  req.requestId = id;
  res.setHeader('X-Request-Id', id);
  next();
}

export default requestIdMiddleware;
