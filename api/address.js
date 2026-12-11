const { igreenFetch, sendJson } = require("./_lib/igreen");

module.exports = async function handler(req, res) {
  if (req.method !== "GET") {
    return sendJson(res, 405, { ok: false, error: "Método não permitido." });
  }

  const cepDigits = String(req.query?.cep || "").replace(/\D/g, "");
  if (cepDigits.length !== 8) {
    return sendJson(res, 400, { ok: false, error: "Informe um CEP válido com 8 dígitos." });
  }

  const result = await igreenFetch(`/config/address/${cepDigits}`, {
    method: "GET",
    timeoutMs: 15000,
    retries: 1,
  });

  if (!result.ok) {
    return sendJson(res, result.status >= 500 ? 502 : result.status, {
      ok: false,
      error: result.status === 404 ? "CEP não encontrado. Preencha o endereço manualmente." : result.userMessage,
    });
  }

  return sendJson(res, 200, {
    ok: true,
    data: result.payload?.data || null,
  });
};
