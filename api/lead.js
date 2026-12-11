const { igreenFetch, isDevEnv, sendJson } = require("./_lib/igreen");
const { checkRegistryKeys, writeRegistryKeys } = require("./_lib/registry");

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

function isAdult(birthDate) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(birthDate || ""))) return false;
  const d = new Date(`${birthDate}T00:00:00`);
  if (Number.isNaN(d.getTime())) return false;
  const now = new Date();
  const age =
    now.getFullYear() -
    d.getFullYear() -
    (now < new Date(now.getFullYear(), d.getMonth(), d.getDate()) ? 1 : 0);
  return age >= 18 && age <= 120;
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
    return sendJson(res, 400, { ok: false, error: "Dados inválidos enviados ao servidor." });
  }

  const accountType = String(body?.accountType || "PF").toUpperCase() === "PJ" ? "PJ" : "PF";
  const d = body?.data || {};
  const idsol = parseInt(String(body?.idsolcontratovalidacao || d.idsolcontratovalidacao || ""), 10);
  const cpfDigits = digits(d.cpf);
  const cnpjDigits = digits(d.cnpj);
  const companyName = String(d.companyName || "").trim();
  const companyFantasyName = String(d.companyFantasyName || "").trim();
  const cepDigits = digits(d.cep);
  const phoneDigits = digits(d.phone);
  const email = String(d.email || "").trim();
  const name = String(d.name || "").trim();
  const birthDate = String(d.birthDate || "").trim();
  const state = String(d.state || "").trim().toUpperCase();
  const powerCompany = String(d.powerCompany || "").trim();
  const installationNumber = String(d.installationNumber || "").trim();
  const averageConsumption = Number(d.averageConsumption);
  const energyBoxType = String(d.energyBoxType || "").trim();
  const address = String(d.address || "").trim();
  const number = String(d.number || "").trim();
  const neighborhood = String(d.neighborhood || "").trim();
  const city = String(d.city || "").trim();

  if (!Number.isInteger(idsol) || idsol <= 0) {
    return sendJson(res, 400, { ok: false, error: "Envie sua fatura e documento antes de concluir." });
  }
  if (accountType === "PJ") {
    if (!validCNPJ(cnpjDigits)) {
      return sendJson(res, 400, { ok: false, error: "Confira o CNPJ informado e tente novamente." });
    }
    if (companyName.length < 3) {
      return sendJson(res, 400, { ok: false, error: "Informe a razão social da empresa." });
    }
  }
  if (!validCPF(cpfDigits)) {
    return sendJson(res, 400, { ok: false, error: "Confira o CPF informado e tente novamente." });
  }
  if (name.length < 5 || name.split(/\s+/).length < 2) {
    return sendJson(res, 400, { ok: false, error: "Informe o nome completo do titular, igual ao documento." });
  }
  if (!isAdult(birthDate)) {
    return sendJson(res, 400, { ok: false, error: "O titular precisa ter 18 anos ou mais." });
  }
  if (phoneDigits.length !== 10 && phoneDigits.length !== 11) {
    return sendJson(res, 400, { ok: false, error: "Informe um celular válido com DDD." });
  }
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/.test(email)) {
    return sendJson(res, 400, { ok: false, error: "Informe um e-mail válido." });
  }
  if (!/^[A-Z]{2}$/.test(state) || cepDigits.length !== 8 || !address || !number || !neighborhood || !city) {
    return sendJson(res, 400, { ok: false, error: "Preencha todos os campos de endereço obrigatórios." });
  }
  if (!powerCompany || !installationNumber || !(averageConsumption > 0)) {
    return sendJson(res, 400, { ok: false, error: "Confira distribuidora, número da instalação e consumo médio." });
  }
  if (!["Monofásico", "Bifásico", "Trifásico"].includes(energyBoxType)) {
    return sendJson(res, 400, { ok: false, error: "Selecione o tipo de caixa de energia." });
  }

  // 1. Checagens prévias: registro próprio + cliente existente + vínculo com outro consultor (trava no servidor)
  const primaryDoc = accountType === "PJ" ? cnpjDigits : cpfDigits;
  try {
    const reg = await checkRegistryKeys({
      documentDigits: primaryDoc,
      email,
      installationNumber,
      powerCompany,
      state,
    });
    if (reg.exists) {
      return sendJson(res, 409, {
        ok: false,
        error: "Você já tem um cadastro em andamento com estes dados. Se precisar de ajuda, fale com a gente.",
      });
    }
  } catch (err) {
    console.warn("[registry] pre-check error:", err?.message || "unknown");
  }

  const checkConsultant = await igreenFetch(
    `/customers/check-consultant?document=${encodeURIComponent(primaryDoc)}`,
    { method: "GET", timeoutMs: 15000, retries: 1 }
  );
  if (checkConsultant.ok && checkConsultant.payload?.data?.exists === true) {
    return sendJson(res, 409, {
      ok: false,
      code: "LINKED_TO_OTHER_CONSULTANT",
      error:
        accountType === "PJ"
          ? "Esse CNPJ já está vinculado a outro licenciado."
          : "Esse CPF já está vinculado a outro licenciado.",
    });
  }

  const checkCustomer = await igreenFetch(
    `/customer/check?document=${encodeURIComponent(cpfDigits)}&email=${encodeURIComponent(email)}`,
    { method: "GET", timeoutMs: 15000, retries: 1 }
  );
  if (checkCustomer.ok && checkCustomer.payload?.data?.exists === true) {
    return sendJson(res, 409, {
      ok: false,
      code: "EMAIL_IN_USE",
      error: "Esse e-mail já possui um cadastro em andamento na iGreen.",
    });
  }

  // 2. Monta payload para POST /connection (sem campo de licenciado — vínculo vem do token)
  const connectionData = {
    installationNumber,
    cpf: cpfDigits,
    name,
    birthDate,
    phone: phoneDigits,
    email,
    powerCompany,
    averageConsumption,
    energyBoxType,
    state,
    cep: cepDigits,
    address,
    number,
    neighborhood,
    city,
    idsolcontratovalidacao: idsol,
    sendcontract: false,
  };

  if (accountType === "PJ") {
    connectionData.cnpj = cnpjDigits;
    connectionData.companyName = companyName;
    if (companyFantasyName) connectionData.companyFantasyName = companyFantasyName.slice(0, 120);
  }

  if (d.complement) connectionData.complement = String(d.complement).trim().slice(0, 120);
  if (typeof d.discount === "number" && d.discount > 0) connectionData.discount = d.discount;
  if (d.energyBillPassword) connectionData.energyBillPassword = String(d.energyBillPassword).slice(0, 20);
  if (d.distributorLogin) connectionData.distributorLogin = String(d.distributorLogin).trim().slice(0, 120);
  if (d.distributorPassword) connectionData.distributorPassword = String(d.distributorPassword).slice(0, 120);

  const connRes = await igreenFetch("/connection", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ data: connectionData }),
    timeoutMs: 45000,
    retries: 0,
  });

  if (!connRes.ok || !connRes.payload?.data?.customerId) {
    return sendJson(res, connRes.status >= 500 ? 502 : connRes.status, {
      ok: false,
      error: connRes.userMessage || "Não foi possível concluir seu cadastro agora. Tente novamente.",
    });
  }

  const { customerId, status, verificationRequired } = connRes.payload.data;

  // 2.1 Grava hashes SHA-256 no Vercel Blob privado após criação confirmada
  try {
    await writeRegistryKeys({
      documentDigits: primaryDoc,
      email,
      installationNumber,
      powerCompany,
      state,
      customerId,
      accountType,
      status: status || "CREATED",
    });
  } catch (err) {
    console.warn("[registry] write error:", { customerId, msg: err?.message || "unknown" });
  }

  // 3. Registrar aceite dos termos (com 1 retry seguro; se falhar, não reenvia POST /connection)
  let termsAccepted = false;
  let termsRequestId = null;
  for (let i = 0; i < 2; i += 1) {
    const termsRes = await igreenFetch(`/customers/${customerId}/terms-acceptance`, {
      method: "POST",
      timeoutMs: 20000,
      retries: 0,
    });
    termsRequestId = termsRes.requestId;
    if (termsRes.ok) {
      termsAccepted = true;
      break;
    }
    if (i === 0) await new Promise((r) => setTimeout(r, 700));
  }

  // 4. Log estruturado de atribuição Kwai (sem dados sensíveis)
  const attr = body?.attribution || {};
  console.info(
    JSON.stringify({
      event: "lead_created",
      customerId,
      status: status || null,
      termsAccepted,
      requestId: connRes.requestId,
      termsRequestId,
      attribution: {
        click_id: attr.click_id || null,
        pixel_id: attr.pixel_id || null,
        CampaignID: attr.CampaignID || null,
        adSETID: attr.adSETID || null,
        CreativeID: attr.CreativeID || null,
        utm_source: attr.utm_source || null,
        utm_medium: attr.utm_medium || null,
        utm_campaign: attr.utm_campaign || null,
        utm_content: attr.utm_content || null,
        utm_term: attr.utm_term || null,
      },
      timestamp: new Date().toISOString(),
    })
  );

  if (!termsAccepted) {
    return sendJson(res, 200, {
      ok: true,
      customerId,
      termsAccepted: false,
      nextStep: "finalizing",
      message: "Cadastro recebido! Estamos finalizando a confirmação dos seus termos.",
    });
  }

  // 5. Em DEV apenas (atrás da flag de ambiente), consulta o código de verificação para testes
  let devCode = null;
  if (isDevEnv() && process.env.IGREEN_ENV !== "prod" && verificationRequired !== false) {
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
    customerId,
    termsAccepted: true,
    nextStep: verificationRequired === false ? "completed" : "verify_code",
    message:
      verificationRequired === false
        ? "Cadastro concluído com sucesso!"
        : "Cadastro criado! Digite o código de 6 dígitos enviado para o seu WhatsApp.",
    ...(devCode ? { devCode } : {}),
  });
};
