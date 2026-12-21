const admin = require('firebase-admin');

function asegurarFirebaseAdmin() {
  if (admin.apps.length > 0) return;

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const credenciales = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    admin.initializeApp({
      credential: admin.credential.cert(credenciales),
    });
    return;
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || '').replace(/\\n/g, '\n');

  if (projectId && clientEmail && privateKey) {
    admin.initializeApp({
      credential: admin.credential.cert({ projectId, clientEmail, privateKey }),
    });
  }
}

module.exports = async function handler(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');

  if (req.method === 'OPTIONS') return res.status(200).end();
  if (req.method !== 'POST') {
    return res.status(405).json({ ok: false, error: 'Método no permitido' });
  }

  try {
    asegurarFirebaseAdmin();
    if (admin.apps.length === 0) {
      return res.status(500).json({ ok: false, error: 'Firebase Admin no configurado' });
    }

    const authHeader = req.headers.authorization || '';
    const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
    if (!token) {
      return res.status(401).json({ ok: false, error: 'Token requerido' });
    }
    await admin.auth().verifyIdToken(token);

    const { paraUid, nombreEmisor, rachaAmigo } = req.body || {};
    if (!paraUid || typeof paraUid !== 'string') {
      return res.status(400).json({ ok: false, error: 'paraUid requerido' });
    }

    const db = admin.firestore();
    const docPrivado = await db.collection('usuarios_privados').doc(paraUid).get();
    const fcmToken = docPrivado.exists ? docPrivado.data()?.fcmToken : null;

    if (!fcmToken) {
      return res.status(200).json({ ok: false, motivo: 'Usuario sin token FCM activo' });
    }

    const emisor = (nombreEmisor || 'Un amigo del Gremio').toString().slice(0, 40);
    const dias = Number(rachaAmigo) > 0 ? ` de ${rachaAmigo} días` : '';

    await admin.messaging().send({
      token: fcmToken,
      notification: {
        title: `🔥 ${emisor} te envió un Toque de Racha`,
        body: `¡No dejes que se apague tu racha${dias}! Completa una misión hoy en Lore.`,
      },
      data: {
        tipo: 'toque_racha',
        emisor,
      },
    });

    return res.status(200).json({ ok: true });
  } catch (err) {
    return res.status(500).json({ ok: false, error: err?.message || 'Error al enviar toque' });
  }
};
