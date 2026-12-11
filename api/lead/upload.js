const { igreenFetch, sendJson } = require("../_lib/igreen");

const ALLOWED_FILE_TYPES = ["energyBill", "personalDocFront", "personalDocBack", "cnpjCard", "socialContract"];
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
    const request = new Request("http://localhost/api/lead/upload", {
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

  const file = form.get("file");
  const fileType = String(form.get("fileType") || "").trim();
  const idVal = parseInt(String(form.get("idsolcontratovalidacao") || ""), 10);
  const energyBillPassword = form.get("energyBillPassword") ? String(form.get("energyBillPassword")).slice(0, 20) : "";
  const holderName = form.get("holderName") ? String(form.get("holderName")).trim().slice(0, 120) : "";

  if (!file || typeof file.arrayBuffer !== "function") {
    return sendJson(res, 400, { ok: false, error: "Selecione um arquivo para enviar." });
  }
  if (!ALLOWED_FILE_TYPES.includes(fileType)) {
    return sendJson(res, 400, { ok: false, error: "Tipo de documento inválido." });
  }
  if (!Number.isInteger(idVal) || idVal <= 0) {
    return sendJson(res, 400, { ok: false, error: "Sessão de envio inválida. Recarregue e tente novamente." });
  }

  const mime = String(file.type || "").toLowerCase();
  if (fileType === "socialContract") {
    if (mime !== "application/pdf") {
      return sendJson(res, 400, {
        ok: false,
        error: "O contrato social precisa ser enviado em PDF.",
      });
    }
  } else if (mime && !ALLOWED_MIMES.includes(mime)) {
    return sendJson(res, 400, {
      ok: false,
      error: "Formato não aceito. Envie em PDF, JPG ou PNG.",
    });
  }

  const fileBytes = await file.arrayBuffer();
  const fileName = String(file.name || `${fileType}.jpg`).replace(/[^\w.\-]/g, "_");
  const blob = new Blob([fileBytes], { type: mime || "application/octet-stream" });

  // 1. Envia para /connection/files
  const connForm = new FormData();
  connForm.append("file", blob, fileName);
  connForm.append("fileType", fileType);
  connForm.append("idsolcontratovalidacao", String(idVal));
  if (fileType === "energyBill" && energyBillPassword) {
    connForm.append("energyBillPassword", energyBillPassword);
  }
  if (fileType === "energyBill" && holderName) {
    connForm.append("holderName", holderName);
  }

  const uploadRes = await igreenFetch("/connection/files", {
    method: "POST",
    body: connForm,
    timeoutMs: 85000,
    retries: 0,
  });

  if (!uploadRes.ok) {
    return sendJson(res, uploadRes.status >= 500 ? 502 : uploadRes.status, {
      ok: false,
      error: uploadRes.userMessage,
    });
  }

  // 2. Leitura automática (extrator) para fatura ou frente do documento
  let extracted = null;
  let documentValidation = uploadRes.payload?.data?.documentValidation || null;
  let reason = null;
  let warning = uploadRes.payload?.data?.warning || null;

  if (fileType === "energyBill") {
    const readForm = new FormData();
    readForm.append("file", blob, fileName);
    readForm.append("idsolcontratovalidacao", String(idVal));
    if (energyBillPassword) readForm.append("energyBillPassword", energyBillPassword);
    if (holderName) readForm.append("holderName", holderName);

    const readRes = await igreenFetch("/extractor/read-energy-bill", {
      method: "POST",
      body: readForm,
      timeoutMs: 85000,
      retries: 0,
    });

    if (readRes.ok && readRes.payload?.data) {
      documentValidation = readRes.payload.data.documentValidation || documentValidation;
      reason = readRes.payload.data.reason || null;
      warning = readRes.payload.data.warning || warning;
      if (readRes.payload.data.energyBill) {
        extracted = readRes.payload.data.energyBill;
      }
    }
  } else if (fileType === "personalDocFront") {
    const readForm = new FormData();
    readForm.append("personalDocFront", blob, fileName);
    readForm.append("idsolcontratovalidacao", String(idVal));

    const readRes = await igreenFetch("/extractor/read-personal-document", {
      method: "POST",
      body: readForm,
      timeoutMs: 85000,
      retries: 0,
    });

    if (readRes.ok && readRes.payload?.data) {
      documentValidation = readRes.payload.data.documentValidation || documentValidation;
      reason = readRes.payload.data.reason || null;
      warning = readRes.payload.data.warning || warning;
      if (readRes.payload.data.personalDocument) {
        extracted = readRes.payload.data.personalDocument;
      }
    }
  }

  return sendJson(res, 200, {
    ok: true,
    fileType,
    documentValidation,
    reason,
    warning: warning ? { code: warning.code || null, message: warning.message || null } : null,
    extracted,
  });
}

handler.config = {
  api: {
    bodyParser: false,
  },
};

module.exports = handler;
