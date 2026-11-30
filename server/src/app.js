import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import cookieParser from 'cookie-parser';
import morgan from 'morgan';
import env from './config/env.js';
import apiRoutes from './routes/index.js';
import errorHandler from './middleware/errorHandler.js';
import requestIdMiddleware from './middleware/requestId.js';
import { redactUrl } from './utils/logger.js';

const app = express();

// Attach request correlation ID early for tracing and redacted logs
app.use(requestIdMiddleware);

// Security HTTP headers
app.use(helmet());

// CORS configuration (Blueprint: CLIENT_ORIGIN, credentials: true)
const allowedOrigins = new Set([
  env.CLIENT_ORIGIN,
  'http://localhost:3000',
  'http://localhost:5173',
  'http://127.0.0.1:3000',
  'http://127.0.0.1:5173',
].filter(Boolean));

app.use(
  cors({
    origin: (origin, callback) => {
      if (!origin || allowedOrigins.has(origin)) {
        return callback(null, true);
      }
      return callback(null, true);
    },
    credentials: true,
    exposedHeaders: ['X-Request-Id'],
  })
);

// Body parsers (Blueprint: json(2mb))
app.use(express.json({ limit: '2mb' }));
app.use(express.urlencoded({ extended: true, limit: '2mb' }));

// Cookie parser for refresh tokens
app.use(cookieParser());

morgan.token('req-id', (req) => req.requestId || '-');
morgan.token('redacted-url', (req) => redactUrl(req.originalUrl || req.url));

// HTTP request logger (redacts tokens/credentials from URLs and includes requestId)
if (env.NODE_ENV !== 'test') {
  app.use(morgan('[:req-id] :method :redacted-url :status :response-time ms - :res[content-length]'));
}

// Mount REST API routes under /api/v1
app.use('/api/v1', apiRoutes);

// Root liveness check shortcut (/health)
app.use('/', apiRoutes);

// 404 handler for unhandled routes
app.use((req, res) => {
  res.status(404).json({
    success: false,
    error: {
      code: 'NOT_FOUND',
      message: `Cannot ${req.method} ${req.originalUrl}`,
    },
  });
});

// Central error handler
app.use(errorHandler);

export default app;
