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

async function llamarGemini(prompt) {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) return null;

  const modelo = process.env.GEMINI_MODEL || 'gemini-2.5-flash';
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${modelo}:generateContent?key=${encodeURIComponent(apiKey)}`;

  const respuesta = await fetch(url, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      systemInstruction: {
        parts: [
          {
            text: 'Eres el Oráculo académico de la app Lore. Responde SIEMPRE en español y devuelve exclusivamente JSON válido sin bloques markdown.',
          },
        ],
      },
      contents: [{ role: 'user', parts: [{ text: prompt }] }],
      generationConfig: {
        temperature: 0.4,
        responseMimeType: 'application/json',
      },
    }),
  });

  if (!respuesta.ok) {
    const detalle = await respuesta.text();
    throw new Error(`Gemini error ${respuesta.status}: ${detalle.slice(0, 180)}`);
  }

  const data = await respuesta.json();
  const texto = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
  return { proveedor: modelo, contenido: texto };
}

async function llamarGroq(prompt) {
  const apiKey = process.env.GROQ_API_KEY;
  if (!apiKey) return null;

  const modelo = process.env.GROQ_MODEL || 'llama-3.3-70b-versatile';
  const respuesta = await fetch('https://api.groq.com/openai/v1/chat/completions', {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${apiKey}`,
    },
    body: JSON.stringify({
      model: modelo,
      temperature: 0.4,
      response_format: { type: 'json_object' },
      messages: [
        {
          role: 'system',
          content: 'Eres el Oráculo académico de la app Lore. Responde SIEMPRE en español y devuelve exclusivamente JSON válido.',
        },
        { role: 'user', content: prompt },
      ],
    }),
  });

  if (!respuesta.ok) {
    const detalle = await respuesta.text();
    throw new Error(`Groq error ${respuesta.status}: ${detalle.slice(0, 180)}`);
  }

  const data = await respuesta.json();
  const texto = data?.choices?.[0]?.message?.content || '';
  return { proveedor: modelo, contenido: texto };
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

    // Verifica sesión del usuario en Firebase Authentication
    if (admin.apps.length > 0) {
      const authHeader = req.headers.authorization || '';
      const token = authHeader.startsWith('Bearer ') ? authHeader.slice(7).trim() : '';
      if (!token) {
        return res.status(401).json({ ok: false, error: 'Token de sesión requerido' });
      }
      await admin.auth().verifyIdToken(token);
    }

    const { prompt } = req.body || {};
    if (!prompt || typeof prompt !== 'string' || prompt.trim().length < 10) {
      return res.status(400).json({ ok: false, error: 'Prompt inválido' });
    }

    const resultado = (await llamarGemini(prompt)) || (await llamarGroq(prompt));
    if (!resultado || !resultado.contenido) {
      return res.status(503).json({
        ok: false,
        error: 'Configura GEMINI_API_KEY o GROQ_API_KEY en Vercel Environment Variables.',
      });
    }

    return res.status(200).json({
      ok: true,
      proveedor: resultado.proveedor,
      contenido: resultado.contenido,
    });
  } catch (err) {
    return res.status(500).json({
      ok: false,
      error: err?.message || 'Error interno en el Oráculo IA',
    });
  }
};
