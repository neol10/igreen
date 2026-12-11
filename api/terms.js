const { igreenFetch, sendJson } = require("./_lib/igreen");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  const accountType = String(req.query?.accountType || "PF").toUpperCase();
  const state = String(req.query?.state || "").trim().toUpperCase();
  const powerCompany = String(req.query?.powerCompany || "").trim();
  const averageConsumption = String(req.query?.averageConsumption || "").trim();

  if (accountType !== "PF" && accountType !== "PJ") {
    return sendJson(res, 400, { ok: false, error: "Tipo de conta inválido." });
  }
  if (!/^[A-Z]{2}$/.test(state) || !powerCompany || !(parseFloat(averageConsumption) > 0)) {
    return sendJson(res, 400, {
      ok: false,
      error: "Informe estado, distribuidora e consumo médio para carregar os termos.",
    });
  }

  const params = new URLSearchParams({
    accountType,
    state,
    powerCompany,
    averageConsumption,
  });
  if (req.query?.discount !== undefined && req.query.discount !== "") {
    params.set("discount", String(req.query.discount));
  }
  if (req.query?.name) {
    params.set("name", String(req.query.name).slice(0, 255));
  }

  const result = await igreenFetch(`/config/terms?${params.toString()}`, {
    method: "GET",
    timeoutMs: 25000,
    retries: 1,
  });

  if (!result.ok) {
    return sendJson(res, result.status >= 500 ? 502 : result.status, {
      ok: false,
      error: result.userMessage,
    });
  }

  return sendJson(res, 200, {
    ok: true,
    data: result.payload?.data || null,
  });
};
