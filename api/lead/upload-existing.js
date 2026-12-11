const { igreenFetch, sendJson } = require("../_lib/igreen");

const MAP_FILE_TYPES = {
  energyBill: "energy-bill",
  personalDocFront: "personal-doc-front",
  personalDocBack: "personal-doc-back",
  cnpjCard: "cnpj-card",
  socialContract: "social-contract",
};
const ALLOWED_MIMES = ["application/pdf", "image/jpeg", "image/jpg", "image/png"];

function readRawBody(req, maxBytes = 4.4 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error("PAYLOAD_TOO_LARGE"));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  let form;
  try {
    const raw = await readRawBody(req);
    const request = new Request("http://localhost/api/lead/upload-existing", {
      method: "POST",
      headers: { "content-type": req.headers["content-type"] || "" },
      body: raw,
    });
    form = await request.formData();
  } catch (err) {
    if (err && err.message === "PAYLOAD_TOO_LARGE") {
      return sendJson(res, 413, {
        ok: false,
        error: "Arquivo muito grande para envio direto. Envie uma foto da conta ou um PDF menor (até 4 MB).",
      });
    }
    return sendJson(res, 400, { ok: false, error: "Não foi possível ler o arquivo enviado." });
  }

  const customerId = parseInt(String(form.get("customerId") || ""), 10);
  const fileTypeRaw = String(form.get("fileType") || "").trim();
  const mappedType = MAP_FILE_TYPES[fileTypeRaw] || fileTypeRaw;
  const file = form.get("file");

  if (!Number.isInteger(customerId) || customerId <= 0) {
    return sendJson(res, 400, { ok: false, error: "Identificador do cadastro inválido." });
  }
  if (!Object.values(MAP_FILE_TYPES).includes(mappedType)) {
    return sendJson(res, 400, { ok: false, error: "Tipo de documento inválido." });
  }
  if (!file || typeof file.arrayBuffer !== "function") {
    return sendJson(res, 400, { ok: false, error: "Selecione um arquivo para enviar." });
  }

  const mime = String(file.type || "").toLowerCase();
  if (mappedType === "social-contract") {
    if (mime !== "application/pdf") {
      return sendJson(res, 400, { ok: false, error: "O contrato social precisa ser enviado em PDF." });
    }
  } else if (mime && !ALLOWED_MIMES.includes(mime)) {
    return sendJson(res, 400, { ok: false, error: "Formato não aceito. Envie em PDF, JPG ou PNG." });
  }

  const fileBytes = await file.arrayBuffer();
  const fileName = String(file.name || `${mappedType}.jpg`).replace(/[^\w.\-]/g, "_");
  const blob = new Blob([fileBytes], { type: mime || "application/octet-stream" });

  const outForm = new FormData();
  outForm.append("file", blob, fileName);

  const upRes = await igreenFetch(
    `/customers/${customerId}/upload-files?fileType=${encodeURIComponent(mappedType)}`,
    { method: "POST", body: outForm, timeoutMs: 85000, retries: 0 }
  );

  if (!upRes.ok) {
    return sendJson(res, upRes.status >= 500 ? 502 : upRes.status, {
      ok: false,
      error: upRes.userMessage || "Não foi possível atualizar o documento agora.",
    });
  }

  return sendJson(res, 200, {
    ok: true,
    customerId,
    fileType: mappedType,
    message: "Documento atualizado no seu cadastro!",
  });
}

handler.config = { api: { bodyParser: false } };
module.exports = handler;
