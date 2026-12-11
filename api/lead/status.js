const { igreenFetch, isDevEnv, sendJson } = require("../_lib/igreen");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  const customerId = parseInt(String(req.query?.customerId || ""), 10);
  if (!Number.isInteger(customerId) || customerId <= 0) {
    return sendJson(res, 400, { ok: false, error: "Identificador inválido." });
  }

  const [connRes, verRes, sigRes] = await Promise.all([
    igreenFetch(`/connection/${customerId}`, { method: "GET", timeoutMs: 15000, retries: 1 }),
    igreenFetch(`/connection/${customerId}/verification-status`, { method: "GET", timeoutMs: 15000, retries: 1 }),
    igreenFetch(`/connection/${customerId}/signature-status`, { method: "GET", timeoutMs: 15000, retries: 1 }),
  ]);

  if (!connRes.ok || !connRes.payload?.data) {
    return sendJson(res, connRes.status >= 500 ? 502 : connRes.status, {
      ok: false,
      error: connRes.userMessage || "Não foi possível consultar o andamento do cadastro.",
    });
  }

  const conn = connRes.payload.data;
  const verStatus = verRes.ok ? verRes.payload?.data?.status : null;
  const sigCustomer = sigRes.ok ? sigRes.payload?.data?.customer?.status : null;

  let nextStep = "verify_code";
  if (sigCustomer === "ASSINADO") {
    nextStep = "completed";
  } else if (verStatus === "used" || conn.signatureLink) {
    nextStep = "sign";
  }

  let devCode = null;
  if (nextStep === "verify_code" && isDevEnv() && process.env.IGREEN_ENV !== "prod") {
    const codeRes = await igreenFetch(`/connection/${customerId}/verification-code`, {
      method: "GET",
      timeoutMs: 10000,
      retries: 0,
    });
    if (codeRes.ok && codeRes.payload?.data?.code) {
      devCode = String(codeRes.payload.data.code);
    }
  }

  return sendJson(res, 200, {
    ok: true,
    customerId,
    status: conn.status || null,
    nextStep,
    signatureUrl: conn.signatureLink || null,
    ...(devCode ? { devCode } : {}),
  });
};
