const crypto = require("crypto");
const admin = require("firebase-admin");

const PACKAGE_NAME_PERMITIDO = process.env.ANDROID_PACKAGE_NAME || "com.jaanfg.lore";
const PLANES_PERMITIDOS = new Set([
  "lore_pro_mensual",
  "lore_pro_semestral",
  "lore_pro_anual",
]);

const ESTADOS_ACTIVOS_PLAY = new Set([
  "SUBSCRIPTION_STATE_ACTIVE",
  "SUBSCRIPTION_STATE_IN_GRACE_PERIOD",
  "SUBSCRIPTION_STATE_CANCELED",
]);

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

function base64Url(input) {
  const buffer = Buffer.isBuffer(input) ? input : Buffer.from(input, "utf8");
  return buffer
    .toString("base64")
    .replace(/=/g, "")
    .replace(/\+/g, "-")
    .replace(/\//g, "_");
}

function obtenerCredencialesPlay() {
  if (process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON) {
    const parsed = JSON.parse(process.env.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON);
    return {
      clientEmail: parsed.client_email,
      privateKey: (parsed.private_key || "").replace(/\\n/g, "\n"),
    };
  }

  const clientEmail = process.env.GOOGLE_PLAY_CLIENT_EMAIL;
  const privateKey = (process.env.GOOGLE_PLAY_PRIVATE_KEY || "").replace(/\\n/g, "\n");
  if (clientEmail && privateKey) {
    return { clientEmail, privateKey };
  }

  return null;
}

async function obtenerAccessTokenGooglePlay(clientEmail, privateKey) {
  const ahoraSeg = Math.floor(Date.now() / 1000);
  const header = base64Url(JSON.stringify({ alg: "RS256", typ: "JWT" }));
  const payload = base64Url(
    JSON.stringify({
      iss: clientEmail,
      scope: "https://www.googleapis.com/auth/androidpublisher",
      aud: "https://oauth2.googleapis.com/token",
      iat: ahoraSeg,
      exp: ahoraSeg + 3600,
    })
  );

  const firma = crypto
    .createSign("RSA-SHA256")
    .update(`${header}.${payload}`)
    .sign(privateKey);

  const assertion = `${header}.${payload}.${base64Url(firma)}`;

  const tokenRes = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer",
      assertion,
    }).toString(),
  });

  const tokenJson = await tokenRes.json();
  if (!tokenRes.ok || !tokenJson.access_token) {
    throw new Error(tokenJson.error_description || "No se pudo obtener token OAuth2 para Google Play.");
  }
  return tokenJson.access_token;
}

async function consultarSuscripcionPlay(packageName, purchaseToken, accessToken) {
  const url = `https://androidpublisher.googleapis.com/androidpublisher/v3/applications/${encodeURIComponent(
    packageName
  )}/purchases/subscriptionsv2/tokens/${encodeURIComponent(purchaseToken)}`;

  const res = await fetch(url, {
    method: "GET",
    headers: {
      Authorization: `Bearer ${accessToken}`,
      Accept: "application/json",
    },
  });

  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const detalle = data?.error?.message || `HTTP ${res.status}`;
    throw new Error(`Google Play rechazó la verificación: ${detalle}`);
  }
  return data;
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

    // 1. Verificar identidad real del usuario con Firebase ID Token
    const authHeader = req.headers.authorization || "";
    const idToken = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!idToken) {
      return res.status(401).json({ ok: false, error: "Falta token de autenticación." });
    }

    const decoded = await admin.auth().verifyIdToken(idToken);
    const uid = decoded.uid;

    // 2. Validar parámetros de entrada
    const { packageName, productId, purchaseToken } = req.body || {};
    if (packageName !== PACKAGE_NAME_PERMITIDO) {
      return res.status(400).json({ ok: false, error: "Paquete de aplicación no autorizado." });
    }
    if (!productId || !PLANES_PERMITIDOS.has(productId)) {
      return res.status(400).json({ ok: false, error: "Producto de suscripción no válido." });
    }
    if (!purchaseToken || typeof purchaseToken !== "string" || purchaseToken.length < 12) {
      return res.status(400).json({ ok: false, error: "Token de compra inválido." });
    }

    // 3. Verificar credenciales de Google Play Developer API
    const credPlay = obtenerCredencialesPlay();
    if (!credPlay) {
      return res.status(503).json({
        ok: false,
        error: "Falta configurar GOOGLE_PLAY_SERVICE_ACCOUNT_JSON en Vercel.",
      });
    }

    // 4. Anti-fraude: evitar que un mismo recibo active Lore Pro en múltiples cuentas
    const db = admin.firestore();
    const tokenHash = crypto.createHash("sha256").update(purchaseToken).digest("hex");
    const tokenDocRef = db.collection("suscripciones_tokens").doc(tokenHash);
    const tokenSnap = await tokenDocRef.get();

    if (tokenSnap.exists && tokenSnap.data()?.uid && tokenSnap.data().uid !== uid) {
      return res.status(409).json({
        ok: false,
        error: "Este recibo de Google Play ya está vinculado a otra cuenta de Lore.",
      });
    }

    // 5. Consultar estado real en Google Play Developer API v3 (subscriptionsv2)
    const accessToken = await obtenerAccessTokenGooglePlay(
      credPlay.clientEmail,
      credPlay.privateKey
    );
    const playData = await consultarSuscripcionPlay(packageName, purchaseToken, accessToken);

    const estadoPlay = playData.subscriptionState || "SUBSCRIPTION_STATE_UNSPECIFIED";
    const lineItems = Array.isArray(playData.lineItems) ? playData.lineItems : [];
    const itemMatch =
      lineItems.find((item) => item.productId === productId) || lineItems[0] || null;

    const expiraEnMs = itemMatch?.expiryTime ? Date.parse(itemMatch.expiryTime) || 0 : 0;
    const ahora = Date.now();
    const vigente = expiraEnMs > ahora;
    const esPro = ESTADOS_ACTIVOS_PLAY.has(estadoPlay) && vigente;
    const planActivoId = esPro ? itemMatch?.productId || productId : "";
    const origen = esPro ? "GOOGLE_PLAY" : "FREE";

    // 6. Guardar vínculo del token y entitlement oficial en Firestore (Admin SDK)
    const batch = db.batch();

    batch.set(
      tokenDocRef,
      {
        uid,
        productId: itemMatch?.productId || productId,
        estadoPlay,
        expiraEnMs,
        latestOrderId: playData.latestOrderId || "",
        actualizadoEnMs: ahora,
      },
      { merge: true }
    );

    batch.set(
      db.collection("usuarios_privados").doc(uid),
      {
        suscripcionPro: {
          esPro,
          planActivoId,
          origen,
          expiraEnMs: esPro ? expiraEnMs : 0,
          actualizadoEnMs: ahora,
          estadoPlay,
          validadoEnServidor: true,
        },
      },
      { merge: true }
    );

    await batch.commit();

    return res.status(200).json({
      ok: true,
      esPro,
      planActivoId,
      origen,
      expiraEnMs: esPro ? expiraEnMs : 0,
    });
  } catch (err) {
    console.error("Error validando suscripción Lore Pro:", err);
    return res.status(500).json({
      ok: false,
      error: err.message || "Error interno al validar suscripción.",
    });
  }
};
