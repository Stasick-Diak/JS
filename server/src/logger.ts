import pino from 'pino';

export function createLogger(level: string = 'info') {
  return pino({
    level,
    base: { service: 'space-arcade-server' },
    redact: {
      paths: ['password', 'token', 'secret', 'authorization', '*.password', '*.token', '*.secret'],
      censor: '[REDACTED]'
    },
    timestamp: pino.stdTimeFunctions.isoTime
  });
}

export type AppLogger = ReturnType<typeof createLogger>;