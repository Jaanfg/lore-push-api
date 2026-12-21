const admin = require("firebase-admin");

const DIAS_POR_REFERIDO = 7;
const TOPE_MAXIMO_DIAS_REFERIDO = 30;
const MS_POR_DIA = 24 * 60 * 60 * 1000;

function inicializarFirebaseAdmin() {
  if (admin.apps.length > 0) return admin.app();

  if (process.env.FIREBASE_SERVICE_ACCOUNT_JSON) {
    const serviceAccount = JSON.parse(process.env.FIREBASE_SERVICE_ACCOUNT_JSON);
    if (serviceAccount.private_key) {
      serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
    }
    return admin.initializeApp({
      credential: admin.credential.cert(serviceAccount),
    });
  }

  const projectId = process.env.FIREBASE_PROJECT_ID;
  const clientEmail = process.env.FIREBASE_CLIENT_EMAIL;
  const privateKey = (process.env.FIREBASE_PRIVATE_KEY || "").replace(/\\n/g, "\n");

  if (!projectId || !clientEmail || !privateKey) {
    throw new Error("Faltan credenciales de Firebase Admin en variables de entorno de Vercel.");
  }

  return admin.initializeApp({
    credential: admin.credential.cert({
      projectId,
      clientEmail,
      privateKey,
    }),
  });
}

function calcularNuevaSuscripcionConBono(suscripcionActual, ahoraMs, diasExtra) {
  const actual = suscripcionActual && typeof suscripcionActual === "object" ? suscripcionActual : {};
  const diasPrevios = Number(actual.diasReferidoAcumulados || 0);
  const diasDisponibles = Math.max(0, TOPE_MAXIMO_DIAS_REFERIDO - diasPrevios);
  const diasAplicados = Math.min(diasExtra, diasDisponibles);

  const expiraPrevia = Number(actual.expiraEnMs || 0);
  const baseMs = expiraPrevia > ahoraMs ? expiraPrevia : ahoraMs;
  const nuevaExpiraMs = diasAplicados > 0 ? baseMs + diasAplicados * MS_POR_DIA : expiraPrevia;

  // Si ya tiene Google Play activo, respeta su origen y solo extiende la vigencia
  const mantienePlay = actual.esPro === true && actual.origen === "GOOGLE_PLAY";

  return {
    diasAplicados,
    diasTotales: diasPrevios + diasAplicados,
    expiraEnMs: nuevaExpiraMs,
    objetoFirestore: {
      ...actual,
      esPro: nuevaExpiraMs > ahoraMs || actual.esPro === true,
      planActivoId: mantienePlay ? actual.planActivoId : "lore_pro_referido",
      origen: mantienePlay ? "GOOGLE_PLAY" : "REFERIDO",
      expiraEnMs: nuevaExpiraMs,
      diasReferidoAcumulados: diasPrevios + diasAplicados,
      actualizadoEnMs: ahoraMs,
      validadoEnServidor: true,
    },
  };
}

module.exports = async function handler(req, res) {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type, Authorization");

  if (req.method === "OPTIONS") {
    return res.status(204).end();
  }

  if (req.method !== "POST") {
    return res.status(405).json({ ok: false, error: "Método no permitido. Usa POST." });
  }

  try {
    inicializarFirebaseAdmin();

    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      return res.status(401).json({ ok: false, error: "Falta token de autenticación." });
    }

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uidInvitado = decoded.uid;

    const codigoRaw = String(req.body?.codigoReferido || "").trim().toUpperCase();
    const misionesPayload = Number(req.body?.misionesCompletadas || 0);

    if (!/^LORE-[A-Z0-9]{6}$/.test(codigoRaw)) {
      return res.status(400).json({ ok: false, error: "Código de invitación con formato inválido." });
    }

    const db = admin.firestore();
    const ahoraMs = Date.now();

    const resultado = await db.runTransaction(async (tx) => {
      const codigoRef = db.collection("codigos_referido").doc(codigoRaw);
      const canjeRef = db.collection("referidos_canjeados").doc(uidInvitado);
      const invitadoPubRef = db.collection("usuarios_publicos").doc(uidInvitado);
      const invitadoPrivRef = db.collection("usuarios_privados").doc(uidInvitado);

      const [codigoSnap, canjeSnap, invitadoPubSnap, invitadoPrivSnap] = await Promise.all([
        tx.get(codigoRef),
        tx.get(canjeRef),
        tx.get(invitadoPubRef),
        tx.get(invitadoPrivRef),
      ]);

      if (!codigoSnap.exists) {
        throw Object.assign(new Error("El código de invitación no existe. Revisa que esté bien escrito."), {
          status: 404,
        });
      }

      if (canjeSnap.exists) {
        throw Object.assign(new Error("Tu cuenta ya canjeó un código de invitación anteriormente."), {
          status: 409,
        });
      }

      const uidAnfitrion = String(codigoSnap.data()?.uid || "");
      if (!uidAnfitrion || uidAnfitrion === uidInvitado) {
        throw Object.assign(new Error("No puedes canjear tu propio código de invitación."), {
          status: 400,
        });
      }

      const misionesPublicas = Number(invitadoPubSnap.data()?.misionesCompletadas || 0);
      if (Math.max(misionesPublicas, misionesPayload) < 1) {
        throw Object.assign(
          new Error("Completa al menos 1 misión académica antes de desbloquear tus 7 días gratis."),
          { status: 400 }
        );
      }

      const anfitrionPrivRef = db.collection("usuarios_privados").doc(uidAnfitrion);
      const anfitrionPrivSnap = await tx.get(anfitrionPrivRef);

      const bonoInvitado = calcularNuevaSuscripcionConBono(
        invitadoPrivSnap.data()?.suscripcionPro,
        ahoraMs,
        DIAS_POR_REFERIDO
      );

      const bonoAnfitrion = calcularNuevaSuscripcionConBono(
        anfitrionPrivSnap.data()?.suscripcionPro,
        ahoraMs,
        DIAS_POR_REFERIDO
      );

      tx.set(
        canjeRef,
        {
          uidInvitado,
          uidAnfitrion,
          codigo: codigoRaw,
          diasInvitado: bonoInvitado.diasAplicados,
          diasAnfitrion: bonoAnfitrion.diasAplicados,
          canjeadoEnMs: ahoraMs,
        },
        { merge: false }
      );

      tx.set(
        invitadoPrivRef,
        { suscripcionPro: bonoInvitado.objetoFirestore },
        { merge: true }
      );

      if (bonoAnfitrion.diasAplicados > 0) {
        tx.set(
          anfitrionPrivRef,
          { suscripcionPro: bonoAnfitrion.objetoFirestore },
          { merge: true }
        );
      }

      return bonoInvitado;
    });

    return res.status(200).json({
      ok: true,
      diasOtorgados: resultado.diasAplicados,
      diasTotalesReferido: resultado.diasTotales,
      expiraEnMs: resultado.expiraEnMs,
      mensaje: `¡Pacto completado! Tú y tu compañero desbloquearon ${resultado.diasAplicados} días de Lore Pro.`,
    });
  } catch (err) {
    const status = err.status || 500;
    return res.status(status).json({
      ok: false,
      error: err.message || "Error interno al canjear código de invitación.",
    });
  }
};
