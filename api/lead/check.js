const { igreenFetch, sendJson } = require("../_lib/igreen");
const { checkRegistryKeys } = require("../_lib/registry");

function digits(v) {
  return String(v || "").replace(/\D/g, "");
}

function validCPF(v) {
  const d = digits(v);
  if (d.length !== 11 || /^(\d)\1{10}$/.test(d)) return false;
  const calc = (len) => {
    let sum = 0;
    for (let i = 0; i < len; i += 1) sum += parseInt(d[i], 10) * (len + 1 - i);
    const mod = (sum * 10) % 11;
    return mod === 10 ? 0 : mod;
  };
  return calc(9) === parseInt(d[9], 10) && calc(10) === parseInt(d[10], 10);
}

function validCNPJ(v) {
  const d = digits(v);
  if (d.length !== 14 || /^(\d)\1{13}$/.test(d)) return false;
  const calc = (len) => {
    let sum = 0;
    let pos = len - 7;
    for (let i = len; i >= 1; i -= 1) {
      sum += parseInt(d[len - i], 10) * pos;
      pos -= 1;
      if (pos < 2) pos = 9;
    }
    const mod = sum % 11;
    return mod < 2 ? 0 : 11 - mod;
  };
  return calc(12) === parseInt(d[12], 10) && calc(13) === parseInt(d[13], 10);
}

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

  const accountType = String(body?.accountType || "PF").toUpperCase() === "PJ" ? "PJ" : "PF";
  const docDigits = digits(body?.document);
  const email = String(body?.email || "").trim();
  const installationNumber = String(body?.installationNumber || "").trim();
  const powerCompany = String(body?.powerCompany || "").trim();
  const state = String(body?.state || "").trim().toUpperCase();

  if (docDigits) {
    if (accountType === "PF" && !validCPF(docDigits)) {
      return sendJson(res, 400, { ok: false, error: "Confira o CPF informado." });
    }
    if (accountType === "PJ" && !validCNPJ(docDigits)) {
      return sendJson(res, 400, { ok: false, error: "Confira o CNPJ informado." });
    }
  }

  // 1. Consulta primeiro o registro próprio (hashes SHA-256 no Vercel Blob privado)
  try {
    const reg = await checkRegistryKeys({
      documentDigits: docDigits || "",
      email: /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email) ? email : "",
      installationNumber,
      powerCompany,
      state,
    });

    if (reg.exists) {
      let message = "Você já tem um cadastro em andamento com este documento. Se precisar de ajuda, fale com a gente.";
      if (reg.matched === "doc") {
        message =
          accountType === "PJ"
            ? "Você já tem um cadastro em andamento com este CNPJ. Se precisar de ajuda, fale com a gente."
            : "Você já tem um cadastro em andamento com este CPF. Se precisar de ajuda, fale com a gente.";
      } else if (reg.matched === "email") {
        message = "Você já tem um cadastro em andamento com este e-mail. Se precisar de ajuda, fale com a gente.";
      } else if (reg.matched === "installation") {
        message = "Você já tem um cadastro em andamento com esta unidade consumidora. Se precisar de ajuda, fale com a gente.";
      }
      return sendJson(res, 200, {
        ok: true,
        blocked: true,
        message,
      });
    }
  } catch (err) {
    console.warn("[registry] check error:", err?.message || "unknown");
  }

  // 2. Segue checagem na API da iGreen (sem expor origem do bloqueio)
  if (docDigits) {
    const checkConsultant = await igreenFetch(
      `/customers/check-consultant?document=${encodeURIComponent(docDigits)}`,
      { method: "GET", timeoutMs: 15000, retries: 1 }
    );

    if (checkConsultant.ok && checkConsultant.payload?.data?.exists === true) {
      return sendJson(res, 200, {
        ok: true,
        blocked: true,
        message:
          accountType === "PJ"
            ? "Esse CNPJ já possui um cadastro vinculado. Se precisar de ajuda, fale com a gente."
            : "Esse CPF já possui um cadastro vinculado. Se precisar de ajuda, fale com a gente.",
      });
    }
  }

  if (docDigits && email && /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    const checkDocForEmail =
      accountType === "PJ" && validCPF(body?.responsibleCpf) ? digits(body.responsibleCpf) : docDigits;
    const checkCustomer = await igreenFetch(
      `/customer/check?document=${encodeURIComponent(checkDocForEmail)}&email=${encodeURIComponent(email)}`,
      { method: "GET", timeoutMs: 15000, retries: 1 }
    );
    if (checkCustomer.ok && checkCustomer.payload?.data?.exists === true) {
      return sendJson(res, 200, {
        ok: true,
        blocked: true,
        message: "Esse e-mail já está em uso em outro cadastro. Informe outro e-mail para continuar.",
      });
    }
  }

  return sendJson(res, 200, {
    ok: true,
    blocked: false,
  });
};
