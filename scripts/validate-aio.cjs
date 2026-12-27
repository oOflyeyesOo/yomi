// Executed inside an isolated AIOStreams image by release-check.js.
process.env.BASE_URL = 'http://localhost:3000';
process.env.SECRET_KEY = require('node:crypto').randomBytes(32).toString('hex');
const { manifest, metas, meta } = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
import('./packages/core/dist/db/schemas.js').then((schemas) => {
  schemas.ManifestSchema.parse(manifest);
  for (const preview of metas) schemas.MetaPreviewSchema.parse(preview);
  schemas.MetaSchema.parse(meta);
  console.log('AIOStreams accepted the manifest, ' + metas.length + ' previews and ' + meta.videos.length + ' videos.');
  process.exit(0);
}).catch((err) => {
  console.error(err);
  process.exit(1);
});
