import console from 'node:console';
import process from 'node:process';

console.error(
  '[build-info] Standalone post-hoc stamping of existing dist/ is disabled (R18-01). Run `npm run build` (node scripts/build.mjs) to produce an atomic snapshot build with cryptographic artifact digests.'
);
process.exit(1);
