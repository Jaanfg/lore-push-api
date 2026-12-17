const admin = require("firebase-admin");

function obtenerAppFirebase() {
  if (admin.apps.length > 0) {
    return admin.app();
  }

  const raw = process.env.FIREBASE_SERVICE_ACCOUNT_JSON;
  if (!raw) {
    throw new Error("Falta la variable de entorno FIREBASE_SERVICE_ACCOUNT_JSON.");
  }

  let serviceAccount;
  try {
    serviceAccount = JSON.parse(raw);
  } catch (_) {
    const decodificado = Buffer.from(raw, "base64").toString("utf8");
    serviceAccount = JSON.parse(decodificado);
  }

  if (serviceAccount.private_key) {
    serviceAccount.private_key = serviceAccount.private_key.replace(/\\n/g, "\n");
  }

  return admin.initializeApp({
    credential: admin.credential.cert(serviceAccount),
  });
}

function generarChatId(uidA, uidB) {
  return [uidA.trim(), uidB.trim()].sort().join("_");
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return res.status(405).json({ error: "Método no permitido. Usa POST." });
  }

  try {
    obtenerAppFirebase();

    const authHeader = req.headers.authorization || "";
    if (!authHeader.startsWith("Bearer ")) {
      return res.status(401).json({ error: "Falta el token de autenticación." });
    }

    const idToken = authHeader.slice(7).trim();
    const tokenDecodificado = await admin.auth().verifyIdToken(idToken);
    const emisorUid = tokenDecodificado.uid;

    const { tipo, paraUid, titulo, cuerpo } = req.body || {};

    if (!tipo || !paraUid || !titulo || !cuerpo) {
      return res.status(400).json({ error: "Faltan campos obligatorios (tipo, paraUid, titulo, cuerpo)." });
    }

    if (paraUid === emisorUid) {
      return res.status(200).json({ ok: true, omitido: "auto-notificacion" });
    }

    const tiposValidos = ["chat", "solicitud_amistad", "solicitud_aceptada"];
    if (!tiposValidos.includes(tipo)) {
      return res.status(400).json({ error: "Tipo de notificación no válido." });
    }

    const db = admin.firestore();

    // Validación de seguridad en servidor para evitar notificaciones falsas
    if (tipo === "chat") {
      const chatId = generarChatId(emisorUid, paraUid);
      const chatDoc = await db.collection("gremio_chats").doc(chatId).get();
      const participantes = chatDoc.exists ? chatDoc.data().participantes || [] : [];
      if (!participantes.includes(emisorUid) || !participantes.includes(paraUid)) {
        return res.status(403).json({ error: "No perteneces a esta conversación." });
      }
    } else if (tipo === "solicitud_amistad") {
      const solId = `${emisorUid}_${paraUid}`;
      const solDoc = await db.collection("solicitudes_amistad").doc(solId).get();
      if (!solDoc.exists || solDoc.data().estado !== "pendiente") {
        return res.status(403).json({ error: "No existe una solicitud pendiente válida." });
      }
    } else if (tipo === "solicitud_aceptada") {
      const solId = `${paraUid}_${emisorUid}`;
      const solDoc = await db.collection("solicitudes_amistad").doc(solId).get();
      if (!solDoc.exists || solDoc.data().estado !== "aceptada") {
        return res.status(403).json({ error: "No existe una solicitud aceptada válida." });
      }
    }

    // Obtener los tokens FCM registrados del destinatario
    const privadoRef = db.collection("usuarios_privados").doc(paraUid);
    const privadoDoc = await privadoRef.get();
    const tokensRaw = privadoDoc.exists ? privadoDoc.data().fcmTokens : [];
    const tokens = Array.isArray(tokensRaw)
      ? [...new Set(tokensRaw.filter((t) => typeof t === "string" && t.trim().length > 0))]
      : [];

    if (tokens.length === 0) {
      return res.status(200).json({ ok: true, enviados: 0, motivo: "sin_tokens" });
    }

    const tituloLimpio = String(titulo).trim().slice(0, 80);
    const cuerpoLimpio = String(cuerpo).trim().slice(0, 220);
    const canalId = tipo === "chat" ? "lore_chat_gremio" : "lore_social_gremio";

    const respuestaFcm = await admin.messaging().sendEachForMulticast({
      tokens,
      notification: {
        title: tituloLimpio,
        body: cuerpoLimpio,
      },
      data: {
        tipo: String(tipo),
        emisorUid: String(emisorUid),
        titulo: tituloLimpio,
        cuerpo: cuerpoLimpio,
      },
      android: {
        priority: "high",
        notification: {
          channelId: canalId,
          sound: "default",
          tag: `${tipo}_${emisorUid}`,
        },
      },
    });

    // Limpiar automáticamente tokens vencidos o de apps desinstaladas
    const tokensInvalidos = [];
    respuestaFcm.responses.forEach((resp, idx) => {
      if (!resp.success && resp.error) {
        const codigo = resp.error.code;
        if (
          codigo === "messaging/registration-token-not-registered" ||
          codigo === "messaging/invalid-registration-token"
        ) {
          tokensInvalidos.push(tokens[idx]);
        }
      }
    });

    if (tokensInvalidos.length > 0) {
      await privadoRef.update({
        fcmTokens: admin.firestore.FieldValue.arrayRemove(...tokensInvalidos),
      });
    }

    return res.status(200).json({
      ok: true,
      enviados: respuestaFcm.successCount,
      fallidos: respuestaFcm.failureCount,
    });
  } catch (err) {
    console.error("Error en /api/notify:", err);
    return res.status(500).json({ error: err.message || "Error interno al enviar notificación." });
  }
};
