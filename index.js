import { config } from '../config.js';
import { s3Storage } from './s3.js';
import { localStorage } from './local.js';

const drivers = { s3: s3Storage, local: localStorage };

export const storage = drivers[config.storage.driver];

if (!storage) {
  throw new Error(`unknown STORAGE_DRIVER "${config.storage.driver}" (expected: ${Object.keys(drivers).join(', ')})`);
}
