import { startSidecar } from '../../dist/sidecar.mjs';

startSidecar().catch((err) => {
  try {
    process.stderr.write(`[dragon-rider] sidecar fatal: ${err?.message || err}\n`);
  } catch { /* ignore */ }
  process.exit(1);
});
