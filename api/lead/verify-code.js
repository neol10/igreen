const { igreenFetch, isDevEnv, sendJson } = require("../_lib/igreen");

function readJsonBody(req) {
  if (req.body && typeof req.body === "object") return Promise.resolve(req.body);
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}"));
      } catch (e) {
        reject(e);
      }
    });
    req.on("error", reject);
  });
}

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  let body;
  try {
    body = await readJsonBody(req);
  } catch {
    return sendJson(res, 400, { ok: false, error: "Dados inválidos." });
  }

  const customerId = parseInt(String(body?.customerId || ""), 10);
  const action = String(body?.action || "verify");
  const code = String(body?.code || "").replace(/\D/g, "");

  if (!Number.isInteger(customerId) || customerId <= 0) {
    return sendJson(res, 400, { ok: false, error: "Identificador do cadastro inválido." });
  }

  if (action === "resend") {
    const resendRes = await igreenFetch(`/connection/${customerId}/resend-code`, {
      method: "POST",
      timeoutMs: 20000,
      retries: 0,
    });
    if (!resendRes.ok) {
      return sendJson(res, resendRes.status >= 500 ? 502 : resendRes.status, {
        ok: false,
        error: resendRes.userMessage,
      });
    }

    let devCode = null;
    if (isDevEnv() && process.env.IGREEN_ENV !== "prod") {
      const codeRes = await igreenFetch(`/connection/${customerId}/verification-code`, {
        method: "GET",
        timeoutMs: 12000,
        retries: 0,
      });
      if (codeRes.ok && codeRes.payload?.data?.code) {
        devCode = String(codeRes.payload.data.code);
      }
    }

    return sendJson(res, 200, {
      ok: true,
      message: "Enviamos um novo código para o seu WhatsApp.",
      ...(devCode ? { devCode } : {}),
    });
  }

  if (code.length !== 6) {
    return sendJson(res, 400, { ok: false, error: "Digite o código completo de 6 dígitos." });
  }

  // Verifica status de geração de contrato antes de validar o código
  const contractRes = await igreenFetch(`/customers/${customerId}/contract-status`, {
    method: "GET",
    timeoutMs: 15000,
    retries: 1,
  });
  const contractStatus = contractRes.ok ? contractRes.payload?.data?.status : null;
  if (contractStatus && ["pending", "processing", "retrying"].includes(contractStatus)) {
    return sendJson(res, 202, {
      ok: false,
      retryable: true,
      error: "Seu contrato ainda está sendo preparado. Aguarde alguns segundos e clique em confirmar novamente.",
    });
  }

  const verifyRes = await igreenFetch(`/connection/${customerId}/verify-code`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ code }),
    timeoutMs: 25000,
    retries: 0,
  });

  if (!verifyRes.ok) {
    return sendJson(res, verifyRes.status >= 500 ? 502 : verifyRes.status, {
      ok: false,
      error: verifyRes.userMessage,
    });
  }

  return sendJson(res, 200, {
    ok: true,
    customerId,
    message: "Código confirmado! Seu cadastro foi concluído.",
    signatureUrl: verifyRes.payload?.data?.signatureUrl || null,
  });
};
