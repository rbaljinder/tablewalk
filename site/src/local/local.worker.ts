import initSqlJs from 'sql.js';
import { openFile, maxBytes, Unsupported, type Action } from './database';

async function start(wasmBinary: ArrayBuffer) {
  const sqlite = await initSqlJs({ wasmBinary, print: () => {}, printErr: () => {} });
  let session: ReturnType<typeof openFile> | undefined;
  self.onmessage = async ({ data }: MessageEvent<File | Action>) => {
    try {
      if (data instanceof File) {
        if (data.size > maxBytes) throw new Unsupported('Choose a SQLite snapshot up to 16 MiB.');
        session = openFile(sqlite, new Uint8Array(await data.arrayBuffer()));
        self.postMessage({ page: session.read() });
      } else if (session) self.postMessage({ page: session.read(data) });
    } catch (error) {
      // SQLite diagnostics can contain schema names. Never forward or log them.
      session?.close();
      session = undefined;
      self.postMessage({
        error:
          error instanceof Unsupported
            ? error.message
            : 'Cannot read this snapshot. Check for damage or missing WAL data and export a fresh SQLite backup.',
      });
    }
  };
  self.postMessage({ ready: true });
}
self.onmessage = ({ data }: MessageEvent<ArrayBuffer>) => start(data).catch(() => self.postMessage({ failed: true }));
