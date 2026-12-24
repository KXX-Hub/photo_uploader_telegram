// Rounds the coordinates of photos already in Firestore to the precision new
// uploads get (coarseGps). The finer values can't be recovered afterwards.
//   node scripts_coarsen_gps.js           counts what would change
//   node scripts_coarsen_gps.js --write   changes it
const { db, coarseGps } = require('./src/photo-service');

async function coarsenAll({ write }) {
  const { docs } = await db.collection('photos').get();
  const changes = [];
  for (const doc of docs) {
    const { gps } = doc.data();
    const coarse = gps && coarseGps(gps.latitude, gps.longitude);
    if (coarse && (coarse.latitude !== gps.latitude || coarse.longitude !== gps.longitude)) changes.push([doc.ref, coarse]);
  }
  for (let i = 0; write && i < changes.length; i += 400) {
    const batch = db.batch();
    changes.slice(i, i + 400).forEach(([ref, gps]) => batch.update(ref, { gps }));
    await batch.commit();
  }
  return { photos: docs.length, changed: changes.length };
}

if (require.main === module) {
  const write = process.argv.includes('--write');
  coarsenAll({ write })
    .then(({ photos, changed }) => console.log(`${photos} photos, ${changed} ${write ? 'rounded' : 'to round (nothing written; add --write)'}`))
    .catch((err) => {
      console.error('❌ Failed:', err.message);
      process.exitCode = 1;
    });
}

module.exports = { coarsenAll };
