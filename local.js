import fs from 'node:fs/promises';
import path from 'node:path';
import { config } from '../config.js';

const root = config.storage.local.root;
const abs = (key) => path.join(root, key);

/**
 * Same contract as the S3 driver. Point it at an NFS export (ONTAP volume,
 * say) when object storage isn't reachable, or use it for local dev.
 */
export const localStorage = {
  name: 'local',
  location: root,

  async putFile(key, filePath) {
    const dest = abs(key);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    await fs.copyFile(filePath, dest);
    return key;
  },

  async putJson(key, obj) {
    const dest = abs(key);
    await fs.mkdir(path.dirname(dest), { recursive: true });
    // Write-then-rename: readers never observe a partial pointer file.
    const tmp = `${dest}.${process.pid}.tmp`;
    await fs.writeFile(tmp, JSON.stringify(obj, null, 2));
    await fs.rename(tmp, dest);
    return key;
  },

  async getJson(key) {
    try {
      return JSON.parse(await fs.readFile(abs(key), 'utf8'));
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  },

  async getFile(key, destPath) {
    await fs.copyFile(abs(key), destPath);
    return destPath;
  },

  async head(key) {
    try {
      const st = await fs.stat(abs(key));
      return { size: st.size, lastModified: st.mtime };
    } catch (err) {
      if (err.code === 'ENOENT') return null;
      throw err;
    }
  },

  async list(prefix) {
    const dir = abs(prefix);
    const out = [];
    const walk = async (d) => {
      let entries;
      try {
        entries = await fs.readdir(d, { withFileTypes: true });
      } catch (err) {
        if (err.code === 'ENOENT') return;
        throw err;
      }
      for (const e of entries) {
        const full = path.join(d, e.name);
        if (e.isDirectory()) await walk(full);
        else {
          const st = await fs.stat(full);
          out.push({ key: path.relative(root, full), size: st.size, lastModified: st.mtime });
        }
      }
    };
    await walk(dir);
    return out;
  },

  async deleteMany(keys) {
    await Promise.all(keys.map((k) => fs.rm(abs(k), { force: true })));
  },
};
