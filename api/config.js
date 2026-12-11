const { igreenFetch, sendJson } = require("./_lib/igreen");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  const accountType = String(req.query?.accountType || "PF").toUpperCase();
  if (accountType !== "PF" && accountType !== "PJ") {
    return sendJson(res, 400, { ok: false, error: "Tipo de conta inválido." });
  }

  const stateRaw = req.query?.state ? String(req.query.state).trim().toUpperCase() : "";
  if (stateRaw && !/^[A-Z]{2}$/.test(stateRaw)) {
    return sendJson(res, 400, { ok: false, error: "UF inválida." });
  }

  const params = new URLSearchParams({ accountType });
  if (stateRaw) params.set("state", stateRaw);

  const result = await igreenFetch(`/config?${params.toString()}`, {
    method: "GET",
    timeoutMs: 20000,
    retries: 1,
  });

  if (!result.ok) {
    const errBody = {
      ok: false,
      error: result.userMessage,
    };
    if (result.status === 403 && process.env.IGREEN_ENV !== "prod") {
      errBody.diag = result.payload?.error?.code || (result.payload?.raw ? "html_block" : "api_403");
    }
    return sendJson(res, result.status >= 500 ? 502 : result.status, errBody);
  }

  const states = Array.isArray(result.payload?.data) ? result.payload.data : [];
  return sendJson(res, 200, {
    ok: true,
    data: states,
  });
};
