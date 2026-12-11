const { igreenFetch, sendJson } = require("../_lib/igreen");

module.exports = async function handler(req, res) {
  if (req.method !== "POST") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  const result = await igreenFetch("/extractor/init-validation", {
    method: "POST",
    timeoutMs: 20000,
    retries: 1,
  });

  if (!result.ok || !result.payload?.data?.idsolcontratovalidacao) {
    return sendJson(res, result.status >= 500 ? 502 : result.status, {
      ok: false,
      error: result.userMessage || "Não foi possível iniciar o envio agora. Tente novamente.",
    });
  }

  return sendJson(res, 200, {
    ok: true,
    idsolcontratovalidacao: result.payload.data.idsolcontratovalidacao,
  });
};
