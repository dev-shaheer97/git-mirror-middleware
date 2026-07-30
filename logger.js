import pino from 'pino';
import { config } from './config.js';

export const logger = pino({
  level: config.logLevel,
  base: { service: 'git-mirror-middleware' },
  redact: {
    paths: ['req.headers.authorization', 'req.headers["x-hub-signature-256"]', 'req.headers["x-admin-token"]'],
    censor: '[redacted]',
  },
  formatters: {
    level: (label) => ({ level: label }),
  },
});
